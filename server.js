const express = require('express');
const { Pool } = require('pg');
const { OAuth2Client } = require('google-auth-library');
const jwt = require('jsonwebtoken');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// Database setup
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
  // If the database can't be reached within 10 seconds, fail that one request
  // instead of leaving it waiting forever.
  connectionTimeoutMillis: 10000
});

// The database can drop an idle connection at any time (a restart, a network
// blip). Without this listener that stops the whole server. With it, the pool
// throws the broken connection away and opens a new one on the next query.
pool.on('error', (err) => {
  console.error('Database connection dropped:', err.message);
});

async function initDB() {
  // Users table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      google_id TEXT UNIQUE NOT NULL,
      email TEXT NOT NULL,
      name TEXT,
      picture TEXT,
      goal_weight REAL,
      goal_2k REAL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Erg practice table (multiple entries per day allowed)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ergpractice (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      date TEXT NOT NULL,
      minutes REAL NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Migration: add goal columns if missing
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS goal_weight REAL`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS goal_2k REAL`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS goal_weekly_erg REAL`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_dismissed BOOLEAN NOT NULL DEFAULT FALSE`);
    // Existing users with any goal set have effectively already seen/used
    // the app — mark their welcome as dismissed so they don't get prompted.
    await pool.query(`
      UPDATE users SET welcome_dismissed = TRUE
      WHERE welcome_dismissed = FALSE
        AND (goal_weight IS NOT NULL OR goal_2k IS NOT NULL OR goal_weekly_erg IS NOT NULL)
    `);
  } catch (e) { /* ignore */ }

  // Weights table (with user_id)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS weights (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      date TEXT NOT NULL,
      weight REAL NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, date)
    )
  `);

  // Erg times table (with user_id)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ergtimes (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      date TEXT NOT NULL,
      time_seconds REAL NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(user_id, date)
    )
  `);

  // Migration: add user_id column and fix constraints if tables already exist
  try {
    await pool.query(`ALTER TABLE weights ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id)`);
    await pool.query(`ALTER TABLE ergtimes ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id)`);
    // Drop old unique constraint on date alone (if exists)
    await pool.query(`ALTER TABLE weights DROP CONSTRAINT IF EXISTS weights_date_key`);
    await pool.query(`ALTER TABLE ergtimes DROP CONSTRAINT IF EXISTS ergtimes_date_key`);
    // Delete any old entries without a user_id (orphaned data)
    await pool.query(`DELETE FROM weights WHERE user_id IS NULL`);
    await pool.query(`DELETE FROM ergtimes WHERE user_id IS NULL`);
    // Add composite unique if not exists
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'weights_user_id_date_key') THEN
          ALTER TABLE weights ADD CONSTRAINT weights_user_id_date_key UNIQUE (user_id, date);
        END IF;
      END $$;
    `);
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ergtimes_user_id_date_key') THEN
          ALTER TABLE ergtimes ADD CONSTRAINT ergtimes_user_id_date_key UNIQUE (user_id, date);
        END IF;
      END $$;
    `);
  } catch (e) { console.log('Migration note:', e.message); }

  console.log('Database tables ready');
}

// inflate: false = refuse compressed request bodies. The app never sends them,
// and they were the way in for a known crash bug in the body parser.
app.use(express.json({ inflate: false }));
app.use(express.static(path.join(__dirname, 'public')));

// ---- Safety helpers ----

// Every async route must be wrapped in asyncRoute(). Express 4 does not catch
// errors from async functions, and one uncaught error (for example a failed
// database query) stops the whole server. The wrapper hands the error to the
// error handler at the bottom of this file, so only that one request fails.
const asyncRoute = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

// Dates must look like 2026-12-05 and be a real day on the calendar.
function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

// A goal is optional: null or missing means "no goal". Otherwise it must be a
// plain number between min and max.
function isValidGoal(value, min, max) {
  return value == null || (Number.isFinite(value) && value >= min && value <= max);
}

// The :id in URLs like /api/weights/:id must be a whole number that fits in a
// Postgres INTEGER. Express runs this check for every route with :id in its path.
app.param('id', (req, res, next, id) => {
  if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647) {
    return res.status(400).json({ error: 'Invalid id' });
  }
  next();
});

// ---- Auth Middleware ----

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.userId = decoded.userId;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// ---- Auth Routes ----

app.get('/api/auth/config', (req, res) => {
  res.json({ clientId: GOOGLE_CLIENT_ID });
});

app.post('/api/auth/google', asyncRoute(async (req, res) => {
  const { credential } = req.body;
  if (!credential) return res.status(400).json({ error: 'Credential required' });

  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID
    });
    const payload = ticket.getPayload();
    const { sub: googleId, email, name, picture } = payload;

    // Upsert user
    const { rows } = await pool.query(`
      INSERT INTO users (google_id, email, name, picture)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT(google_id) DO UPDATE SET email = $2, name = $3, picture = $4
      RETURNING *
    `, [googleId, email, name || '', picture || '']);

    const user = rows[0];
    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: '30d' });

    res.json({
      token,
      user: { id: user.id, name: user.name, email: user.email, picture: user.picture }
    });
  } catch (err) {
    console.error('Google auth error:', err.message);
    res.status(401).json({ error: 'Invalid Google credential' });
  }
}));

app.get('/api/auth/me', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query('SELECT id, name, email, picture FROM users WHERE id = $1', [req.userId]);
  if (rows.length === 0) return res.status(404).json({ error: 'User not found' });
  res.json(rows[0]);
}));

// ---- Goals API ----
app.get('/api/goals', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT goal_weight, goal_2k, goal_weekly_erg, welcome_dismissed FROM users WHERE id = $1',
    [req.userId]
  );
  if (rows.length === 0) return res.status(404).json({ error: 'User not found' });
  res.json(rows[0]);
}));

app.put('/api/goals', requireAuth, asyncRoute(async (req, res) => {
  const { goal_weight, goal_2k, goal_weekly_erg } = req.body;
  // Same limits as the entries each goal is compared with (10080 = minutes in a week).
  if (!isValidGoal(goal_weight, 1, 500)) return res.status(400).json({ error: 'Goal weight must be between 1 and 500 lbs' });
  if (!isValidGoal(goal_2k, 1, 3600)) return res.status(400).json({ error: '2K goal must be between 1 second and 60 minutes' });
  if (!isValidGoal(goal_weekly_erg, 1, 10080)) return res.status(400).json({ error: 'Weekly erg goal must be between 1 and 10080 minutes' });
  await pool.query(
    'UPDATE users SET goal_weight = $1, goal_2k = $2, goal_weekly_erg = $3 WHERE id = $4',
    [goal_weight ?? null, goal_2k ?? null, goal_weekly_erg ?? null, req.userId]
  );
  res.json({ success: true });
}));

app.post('/api/welcome/dismiss', requireAuth, asyncRoute(async (req, res) => {
  await pool.query('UPDATE users SET welcome_dismissed = TRUE WHERE id = $1', [req.userId]);
  res.json({ success: true });
}));

// ---- Weight API ----

app.get('/api/weights', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM weights WHERE user_id = $1 ORDER BY date ASC', [req.userId]);
  res.json(rows);
}));

app.post('/api/weights', requireAuth, asyncRoute(async (req, res) => {
  const { date, weight } = req.body;
  if (!date || weight == null) return res.status(400).json({ error: 'Date and weight are required' });
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date must look like 2026-12-05' });
  const w = parseFloat(weight);
  if (isNaN(w) || w <= 0 || w > 500) return res.status(400).json({ error: 'Weight must be between 0 and 500 lbs' });
  const { rows } = await pool.query(`
    INSERT INTO weights (user_id, date, weight) VALUES ($1, $2, $3)
    ON CONFLICT(user_id, date) DO UPDATE SET weight = EXCLUDED.weight
    RETURNING *
  `, [req.userId, date, w]);
  res.json(rows[0]);
}));

app.put('/api/weights/:id', requireAuth, asyncRoute(async (req, res) => {
  const { weight } = req.body;
  const { id } = req.params;
  if (weight == null) return res.status(400).json({ error: 'Weight is required' });
  const w = parseFloat(weight);
  if (isNaN(w) || w <= 0 || w > 500) return res.status(400).json({ error: 'Weight must be between 0 and 500 lbs' });
  const { rows } = await pool.query('UPDATE weights SET weight = $1 WHERE id = $2 AND user_id = $3 RETURNING *', [w, id, req.userId]);
  if (rows.length === 0) return res.status(404).json({ error: 'Entry not found' });
  res.json(rows[0]);
}));

app.delete('/api/weights/:id', requireAuth, asyncRoute(async (req, res) => {
  const { id } = req.params;
  const { rowCount } = await pool.query('DELETE FROM weights WHERE id = $1 AND user_id = $2', [id, req.userId]);
  if (rowCount === 0) return res.status(404).json({ error: 'Entry not found' });
  res.json({ success: true });
}));

// ---- 2K Erg Time API ----

app.get('/api/ergtimes', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM ergtimes WHERE user_id = $1 ORDER BY date ASC', [req.userId]);
  res.json(rows);
}));

app.post('/api/ergtimes', requireAuth, asyncRoute(async (req, res) => {
  const { date, time_seconds } = req.body;
  if (!date || time_seconds == null) return res.status(400).json({ error: 'Date and time are required' });
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date must look like 2026-12-05' });
  const t = parseFloat(time_seconds);
  if (isNaN(t) || t <= 0 || t > 3600) return res.status(400).json({ error: 'Time must be between 0 and 60 minutes' });
  const { rows } = await pool.query(`
    INSERT INTO ergtimes (user_id, date, time_seconds) VALUES ($1, $2, $3)
    ON CONFLICT(user_id, date) DO UPDATE SET time_seconds = EXCLUDED.time_seconds
    RETURNING *
  `, [req.userId, date, t]);
  res.json(rows[0]);
}));

app.put('/api/ergtimes/:id', requireAuth, asyncRoute(async (req, res) => {
  const { time_seconds } = req.body;
  const { id } = req.params;
  if (time_seconds == null) return res.status(400).json({ error: 'Time is required' });
  const t = parseFloat(time_seconds);
  if (isNaN(t) || t <= 0 || t > 3600) return res.status(400).json({ error: 'Time must be between 0 and 60 minutes' });
  const { rows } = await pool.query('UPDATE ergtimes SET time_seconds = $1 WHERE id = $2 AND user_id = $3 RETURNING *', [t, id, req.userId]);
  if (rows.length === 0) return res.status(404).json({ error: 'Entry not found' });
  res.json(rows[0]);
}));

app.delete('/api/ergtimes/:id', requireAuth, asyncRoute(async (req, res) => {
  const { id } = req.params;
  const { rowCount } = await pool.query('DELETE FROM ergtimes WHERE id = $1 AND user_id = $2', [id, req.userId]);
  if (rowCount === 0) return res.status(404).json({ error: 'Entry not found' });
  res.json({ success: true });
}));

// ---- Erg Practice API ----

app.get('/api/ergpractice', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM ergpractice WHERE user_id = $1 ORDER BY date ASC, created_at ASC', [req.userId]);
  res.json(rows);
}));

app.post('/api/ergpractice', requireAuth, asyncRoute(async (req, res) => {
  const { date, minutes } = req.body;
  if (!date || minutes == null) return res.status(400).json({ error: 'Date and minutes are required' });
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date must look like 2026-12-05' });
  const m = parseFloat(minutes);
  if (isNaN(m) || m <= 0 || m > 1440) return res.status(400).json({ error: 'Minutes must be between 0 and 1440' });
  const { rows } = await pool.query(
    'INSERT INTO ergpractice (user_id, date, minutes) VALUES ($1, $2, $3) RETURNING *',
    [req.userId, date, m]
  );
  res.json(rows[0]);
}));

app.delete('/api/ergpractice/:id', requireAuth, asyncRoute(async (req, res) => {
  const { id } = req.params;
  const { rowCount } = await pool.query('DELETE FROM ergpractice WHERE id = $1 AND user_id = $2', [id, req.userId]);
  if (rowCount === 0) return res.status(404).json({ error: 'Entry not found' });
  res.json({ success: true });
}));

// ---- Error handler (keep this below every route) ----
// Any error from the routes above lands here. The visitor gets a short
// message, the details go to the server log, and the server keeps running.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // Errors caused by the request itself (for example malformed JSON) arrive
  // with a 4xx status already set. Everything else is our problem: a 500.
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) {
    console.error(`${req.method} ${req.path} failed:`, err);
    // Plain text on purpose. Front-end code that reads every JSON reply as data
    // (ours did until December 2026, and old copies stay open in browser tabs)
    // would mistake a JSON error here for "no goals" or "no entries".
    return res.status(500).type('text').send('Server error, please try again');
  }
  res.status(status).json({ error: 'Invalid request' });
});

// Start server
initDB().then(() => {
  app.listen(PORT, () => {
    console.log(`Project2k is running on port ${PORT}`);
  });
}).catch(err => {
  console.error('Failed to initialize database:', err);
  process.exit(1);
});
