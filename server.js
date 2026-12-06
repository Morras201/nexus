// server.js — TrackLend web server (multi-user, Turso/libSQL storage).
//
// Env vars:
//   TURSO_DATABASE_URL, TURSO_AUTH_TOKEN  — hosted database (required on Render)
//                                           with neither set, falls back to a local
//                                           file (file:local.db) for development.
//   JWT_SECRET          — secret used to sign session tokens. REQUIRED in production.
//                         Generate with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
//   SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / SMTP_FROM — email notifications
//   BUSINESS_NAME       — optional default business name shown before signup
//   DEFAULT_INTEREST_RATE — optional fallback shown on the signup form (percent)

const express = require('express');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// JWT helpers (no external library — keeps dependencies minimal)
// ---------------------------------------------------------------------------
const JWT_SECRET = process.env.JWT_SECRET || (() => {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: JWT_SECRET env var is required in production.');
    process.exit(1);
  }
  // Dev-only deterministic fallback so the server starts without .env
  return 'dev-only-secret-change-me';
})();

function jwtSign(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body   = Buffer.from(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000) })).toString('base64url');
  const sig    = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function jwtVerify(token) {
  try {
    const [header, body, sig] = (token || '').split('.');
    const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
    if (!crypto.timingSafeEqual(Buffer.from(sig || ''), Buffer.from(expected))) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    // Tokens expire after 30 days
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Password hashing (PBKDF2)
// ---------------------------------------------------------------------------
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 100_000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = (stored || '').split(':');
  if (!salt || !hash) return false;
  const attempt = crypto.pbkdf2Sync(password, salt, 100_000, 64, 'sha512').toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(attempt));
}

// ---------------------------------------------------------------------------
// Database schema
// ---------------------------------------------------------------------------
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    passwordHash TEXT NOT NULL,
    businessName TEXT,
    defaultInterestRate REAL,
    createdAt TEXT
  );

  CREATE TABLE IF NOT EXISTS loans (
    id TEXT PRIMARY KEY,
    customer TEXT,
    principal REAL,
    interest REAL,
    totalDue REAL,
    cycleType TEXT,
    rolloverCount INTEGER,
    status TEXT,
    date TEXT,
    repaymentDate TEXT,
    notes TEXT,
    parentId TEXT,
    password TEXT,
    daysLate INTEGER,
    ownerId TEXT
  );

  CREATE TABLE IF NOT EXISTS prefs (
    id INTEGER PRIMARY KEY,
    data TEXT,
    ownerId TEXT
  );

  CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY,
    description TEXT,
    amount REAL,
    category TEXT,
    date TEXT,
    notes TEXT,
    type TEXT,
    receipt TEXT,
    ownerId TEXT
  );

  CREATE TABLE IF NOT EXISTS customer_profiles (
    customer TEXT,
    customerId TEXT,
    phone TEXT,
    email TEXT,
    address TEXT,
    province TEXT,
    town TEXT,
    idNumber TEXT,
    notes TEXT,
    createdAt TEXT,
    ownerId TEXT,
    PRIMARY KEY (customer, ownerId)
  );

  CREATE TABLE IF NOT EXISTS finance_documents (
    id TEXT PRIMARY KEY,
    name TEXT,
    type TEXT,
    customer TEXT,
    status TEXT,
    uploadedAt TEXT,
    fileData TEXT,
    mimeType TEXT,
    errorMessage TEXT,
    extractedName TEXT,
    extractedIdNumber TEXT,
    extractedAddress TEXT,
    extractedPhone TEXT,
    ownerId TEXT
  );

  CREATE TABLE IF NOT EXISTS finance_transactions (
    id TEXT PRIMARY KEY,
    documentId TEXT,
    date TEXT,
    description TEXT,
    amount REAL,
    category TEXT
  );
`;

// One-off column additions for databases created before a field existed.
const MIGRATIONS = [
  `ALTER TABLE loans ADD COLUMN repaymentDate TEXT`,
  `ALTER TABLE expenses ADD COLUMN type TEXT`,
  `ALTER TABLE expenses ADD COLUMN receipt TEXT`,
  `ALTER TABLE customer_profiles ADD COLUMN customerId TEXT`,
  `ALTER TABLE customer_profiles ADD COLUMN createdAt TEXT`,
  `ALTER TABLE customer_profiles ADD COLUMN province TEXT`,
  `ALTER TABLE customer_profiles ADD COLUMN town TEXT`,
  `ALTER TABLE finance_documents ADD COLUMN mimeType TEXT`,
  `ALTER TABLE finance_documents ADD COLUMN extractedName TEXT`,
  `ALTER TABLE finance_documents ADD COLUMN extractedIdNumber TEXT`,
  `ALTER TABLE finance_documents ADD COLUMN extractedAddress TEXT`,
  `ALTER TABLE finance_documents ADD COLUMN extractedPhone TEXT`,
  `ALTER TABLE finance_documents ADD COLUMN ownerId TEXT`,
  `ALTER TABLE expenses ADD COLUMN ownerId TEXT`,
  `ALTER TABLE prefs ADD COLUMN ownerId TEXT`,
  `ALTER TABLE loans ADD COLUMN ownerId TEXT`,
  // Legacy single-owner rows get a placeholder so NOT NULL doesn't break queries
  `UPDATE loans SET ownerId = 'owner' WHERE ownerId IS NULL`,
  `UPDATE expenses SET ownerId = 'owner' WHERE ownerId IS NULL`,
  `UPDATE prefs SET ownerId = 'owner' WHERE ownerId IS NULL`,
  `UPDATE finance_documents SET ownerId = 'owner' WHERE ownerId IS NULL`,
];

let db;

async function setupDb() {
  const { createClient } = require('@libsql/client');
  const client = createClient({
    url: process.env.TURSO_DATABASE_URL || 'file:' + path.join(__dirname, 'local.db'),
    authToken: process.env.TURSO_AUTH_TOKEN
  });
  const toRows = (res) => res.rows.map(row => {
    const o = {};
    res.columns.forEach((c, i) => { o[c] = row[i]; });
    return o;
  });

  for (const stmt of SCHEMA.split(';').map(s => s.trim()).filter(Boolean)) {
    await client.execute(stmt);
  }
  for (const stmt of MIGRATIONS) {
    try { await client.execute(stmt); } catch (e) { /* column already exists / no-op */ }
  }

  return {
    async all(sql, params = []) { return toRows(await client.execute({ sql, args: params })); },
    async run(sql, params = []) { await client.execute({ sql, args: params }); },
    async tx(fn) {
      const t = await client.transaction();
      try {
        await fn({
          all: async (sql, params = []) => toRows(await t.execute({ sql, args: params })),
          run: async (sql, params = []) => { await t.execute({ sql, args: params }); }
        });
        await t.commit();
      } catch (err) { await t.rollback(); throw err; }
    }
  };
}

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------
function requireAuth(req, res, next) {
  // Accept token from Authorization header (Bearer <token>) or cookie
  let token = null;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) token = auth.slice(7);
  if (!token && req.headers.cookie) {
    const match = req.headers.cookie.match(/(?:^|;\s*)tl_token=([^;]+)/);
    if (match) token = decodeURIComponent(match[1]);
  }
  const payload = jwtVerify(token);
  if (!payload || !payload.userId) {
    return res.status(401).json({ error: 'Not authenticated.' });
  }
  req.userId = payload.userId;
  next();
}

// ---------------------------------------------------------------------------
// App boot
// ---------------------------------------------------------------------------
const ready = (async () => {
  db = await setupDb();
  console.log('Database ready.');

  app.set('trust proxy', 1);
  app.use(express.json({ limit: '25mb' }));
  // Only ./public is served — never the project root (that would expose .env, server.js, local.db).
  app.use(express.static(path.join(__dirname, 'public')));

  // -------------------------------------------------------------------------
  // Auth routes (no requireAuth — these are the login/signup endpoints)
  // -------------------------------------------------------------------------

  // POST /api/auth/signup
  // Body: { email, password, businessName, defaultInterestRate }
  app.post('/api/auth/signup', async (req, res) => {
    const { email, password, businessName, defaultInterestRate } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

    const normalizedEmail = (email || '').trim().toLowerCase();
    const existing = await db.all('SELECT id FROM users WHERE email = ?', [normalizedEmail]);
    if (existing.length) return res.status(409).json({ error: 'An account with this email already exists.' });

    const id = 'u_' + Date.now() + '_' + crypto.randomBytes(6).toString('hex');
    const passwordHash = hashPassword(password);
    const createdAt = new Date().toISOString();
    const rate = Number(defaultInterestRate) || Number(process.env.DEFAULT_INTEREST_RATE) || 40;

    await db.run(
      `INSERT INTO users (id, email, passwordHash, businessName, defaultInterestRate, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, normalizedEmail, passwordHash, businessName || '', rate, createdAt]
    );

    // Seed prefs with the interest rate and business name from signup
    const seedPrefs = { preferredInterestRate: rate };
    if (businessName) seedPrefs.businessName = businessName;
    await db.run(
      `INSERT INTO prefs (ownerId, data) VALUES (?, ?)`,
      [id, JSON.stringify(seedPrefs)]
    );

    const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30; // 30 days
    const token = jwtSign({ userId: id, email: normalizedEmail, exp });
    res.json({ ok: true, token, user: { id, email: normalizedEmail, businessName, defaultInterestRate: rate } });
  });

  // POST /api/auth/login
  // Body: { email, password }
  app.post('/api/auth/login', async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });

    const normalizedEmail = (email || '').trim().toLowerCase();
    const rows = await db.all('SELECT * FROM users WHERE email = ?', [normalizedEmail]);
    if (!rows.length || !verifyPassword(password, rows[0].passwordHash)) {
      return res.status(401).json({ error: 'Incorrect email or password.' });
    }

    const user = rows[0];
    const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30; // 30 days
    const token = jwtSign({ userId: user.id, email: user.email, exp });
    res.json({
      ok: true,
      token,
      user: { id: user.id, email: user.email, businessName: user.businessName, defaultInterestRate: user.defaultInterestRate }
    });
  });

  // GET /api/auth/me — returns current user info (used on app load to validate stored token)
  app.get('/api/auth/me', requireAuth, async (req, res) => {
    const rows = await db.all('SELECT id, email, businessName, defaultInterestRate FROM users WHERE id = ?', [req.userId]);
    if (!rows.length) return res.status(404).json({ error: 'User not found.' });
    res.json(rows[0]);
  });

  // POST /api/auth/logout — client can call this; server just signals success
  // (the token is stateless — clearing it client-side is enough)
  app.post('/api/auth/logout', (req, res) => res.json({ ok: true }));

  // -------------------------------------------------------------------------
  // Loans API
  // -------------------------------------------------------------------------
  app.get('/api/loans', requireAuth, async (req, res) => {
    const rows = await db.all('SELECT * FROM loans WHERE ownerId = ?', [req.userId]);
    const loans = rows.map(r => {
      if (r.daysLate === null || r.daysLate === undefined) delete r.daysLate;
      if (!r.repaymentDate) delete r.repaymentDate;
      return r;
    });
    res.json(loans);
  });

  // Replace the entire loan book in one call — mirrors the old saveLoans(loans) pattern.
  app.put('/api/loans', requireAuth, async (req, res) => {
    const loans = req.body;
    if (!Array.isArray(loans)) return res.status(400).json({ error: 'Expected an array of loans.' });

    try {
      await db.tx(async (t) => {
        await t.run('DELETE FROM loans WHERE ownerId = ?', [req.userId]);
        for (const l of loans) {
          await t.run(
            `INSERT INTO loans (id, customer, principal, interest, totalDue,
              cycleType, rolloverCount, status, date, repaymentDate, notes, parentId, password, daysLate, ownerId)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              l.id,
              l.customer || '',
              Number(l.principal) || 0,
              Number(l.interest) || 0,
              Number(l.totalDue) || 0,
              l.cycleType || 'new',
              Number(l.rolloverCount) || 0,
              l.status || 'active',
              l.date || '',
              l.repaymentDate || '',
              l.notes || '',
              l.parentId || null,
              l.password || '',
              l.daysLate === undefined ? null : Number(l.daysLate),
              req.userId
            ]
          );
        }
      });
      res.json({ ok: true, count: loans.length });
    } catch (err) {
      console.error('Failed to save loans:', err);
      res.status(500).json({ error: 'Failed to save loans.' });
    }
  });

  // -------------------------------------------------------------------------
  // Expenses API
  // -------------------------------------------------------------------------
  app.get('/api/expenses', requireAuth, async (req, res) => {
    const rows = await db.all('SELECT * FROM expenses WHERE ownerId = ?', [req.userId]);
    res.json(rows);
  });

  app.put('/api/expenses', requireAuth, async (req, res) => {
    const items = req.body;
    if (!Array.isArray(items)) return res.status(400).json({ error: 'Expected an array of expenses.' });

    try {
      await db.tx(async (t) => {
        await t.run('DELETE FROM expenses WHERE ownerId = ?', [req.userId]);
        for (const e of items) {
          await t.run(
            `INSERT INTO expenses (id, description, amount, category, date, notes, type, receipt, ownerId)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [e.id, e.description || '', Number(e.amount) || 0, e.category || 'Other', e.date || '', e.notes || '', e.type || '', e.receipt || '', req.userId]
          );
        }
      });
      res.json({ ok: true, count: items.length });
    } catch (err) {
      console.error('Failed to save expenses:', err);
      res.status(500).json({ error: 'Failed to save expenses.' });
    }
  });

  // -------------------------------------------------------------------------
  // Customer profiles API
  // -------------------------------------------------------------------------
  app.get('/api/customer-profiles', requireAuth, async (req, res) => {
    const rows = await db.all('SELECT * FROM customer_profiles WHERE ownerId = ?', [req.userId]);
    res.json(rows);
  });

  app.put('/api/customer-profiles', requireAuth, async (req, res) => {
    const items = req.body;
    if (!Array.isArray(items)) return res.status(400).json({ error: 'Expected an array of customer profiles.' });

    try {
      await db.tx(async (t) => {
        await t.run('DELETE FROM customer_profiles WHERE ownerId = ?', [req.userId]);
        for (const p of items) {
          if (!p.customer) continue;
          await t.run(
            `INSERT INTO customer_profiles (customer, customerId, phone, email, address, province, town, idNumber, notes, createdAt, ownerId)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [p.customer, p.customerId || '', p.phone || '', p.email || '', p.address || '', p.province || '', p.town || '', p.idNumber || '', p.notes || '', p.createdAt || '', req.userId]
          );
        }
      });
      res.json({ ok: true, count: items.length });
    } catch (err) {
      console.error('Failed to save customer profiles:', err);
      res.status(500).json({ error: 'Failed to save customer profiles.' });
    }
  });

  // -------------------------------------------------------------------------
  // Finance documents API (OCR pipeline)
  // -------------------------------------------------------------------------
  const lib = (name) => require('./lib/' + name);

  app.get('/api/finance/documents', requireAuth, async (req, res) => {
    const rows = await db.all(
      `SELECT id, name, type, customer, status, uploadedAt, errorMessage,
              extractedName, extractedIdNumber, extractedAddress, extractedPhone
       FROM finance_documents WHERE ownerId = ? ORDER BY uploadedAt DESC`,
      [req.userId]
    );
    res.json(rows);
  });

  app.get('/api/finance/documents/:id/transactions', requireAuth, async (req, res) => {
    const docRows = await db.all('SELECT id FROM finance_documents WHERE id = ? AND ownerId = ?', [req.params.id, req.userId]);
    if (!docRows.length) return res.status(404).json({ error: 'Document not found.' });
    const rows = await db.all('SELECT * FROM finance_transactions WHERE documentId = ? ORDER BY date', [req.params.id]);
    res.json(rows);
  });

  app.post('/api/finance/documents', requireAuth, async (req, res) => {
    const { name, type, customer, fileData, mimeType } = req.body || {};
    if (!name || !type || !fileData) return res.status(400).json({ error: 'name, type and fileData (base64) are required.' });
    if (!['bank_statement', 'id_document', 'proof_of_address'].includes(type)) return res.status(400).json({ error: 'Unrecognized document type.' });

    const id = 'doc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const uploadedAt = new Date().toISOString();

    try {
      await db.run(
        `INSERT INTO finance_documents (id, name, type, customer, status, uploadedAt, fileData, mimeType, errorMessage, ownerId)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, NULL, ?)`,
        [id, name, type, customer || 'Unassigned', uploadedAt, fileData, mimeType || 'application/pdf', req.userId]
      );
    } catch (err) {
      console.error('Failed to save finance document:', err);
      return res.status(500).json({ error: 'Failed to save document.' });
    }

    res.json({ ok: true, id });
    processFinanceDocument(id).catch(err => console.error(`Finance processing error for ${id}:`, err));
  });

  app.get('/api/finance/documents/:id', requireAuth, async (req, res) => {
    const rows = await db.all(
      `SELECT id, name, type, customer, status, uploadedAt, errorMessage,
              extractedName, extractedIdNumber, extractedAddress, extractedPhone
       FROM finance_documents WHERE id = ? AND ownerId = ?`,
      [req.params.id, req.userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Document not found.' });
    res.json(rows[0]);
  });

  app.get('/api/finance/documents-by-customer', requireAuth, async (req, res) => {
    const name = (req.query.customer || '').trim().toLowerCase();
    if (!name) return res.json([]);
    const rows = await db.all(
      `SELECT id, name, type, customer, status,
              extractedName, extractedIdNumber, extractedAddress, extractedPhone
       FROM finance_documents
       WHERE status = 'extracted'
         AND type IN ('id_document', 'proof_of_address')
         AND LOWER(TRIM(customer)) = ?
         AND ownerId = ?`,
      [name, req.userId]
    );
    res.json(rows);
  });

  app.delete('/api/finance/documents/:id', requireAuth, async (req, res) => {
    try {
      const docRows = await db.all('SELECT id FROM finance_documents WHERE id = ? AND ownerId = ?', [req.params.id, req.userId]);
      if (!docRows.length) return res.status(404).json({ error: 'Document not found.' });
      await db.tx(async (t) => {
        await t.run('DELETE FROM finance_transactions WHERE documentId = ?', [req.params.id]);
        await t.run('DELETE FROM finance_documents WHERE id = ?', [req.params.id]);
      });
      res.json({ ok: true });
    } catch (err) {
      console.error('Failed to delete finance document:', err);
      res.status(500).json({ error: 'Failed to delete document.' });
    }
  });

  app.patch('/api/finance/transactions/:id', requireAuth, async (req, res) => {
    const { category } = req.body || {};
    if (!category) return res.status(400).json({ error: 'category is required.' });
    try {
      const owned = await db.all(
        `SELECT t.id FROM finance_transactions t
         JOIN finance_documents d ON d.id = t.documentId
         WHERE t.id = ? AND d.ownerId = ?`,
        [req.params.id, req.userId]
      );
      if (!owned.length) return res.status(404).json({ error: 'Transaction not found.' });
      await db.run('UPDATE finance_transactions SET category = ? WHERE id = ?', [category, req.params.id]);
      res.json({ ok: true });
    } catch (err) {
      console.error('Failed to update transaction category:', err);
      res.status(500).json({ error: 'Failed to update category.' });
    }
  });

  async function processFinanceDocument(id) {
    await db.run("UPDATE finance_documents SET status = 'extracting' WHERE id = ?", [id]);
    try {
      const rows = await db.all('SELECT * FROM finance_documents WHERE id = ?', [id]);
      const doc = rows[0];
      if (!doc) return;

      if (doc.type === 'bank_statement') {
        const buffer = Buffer.from(doc.fileData, 'base64');
        const { text } = await lib('financeOcr').extractTextFromPdf(buffer);
        const transactions = lib('financeParse').parseTransactionsFromText(text);
        await db.tx(async (t) => {
          for (const txn of transactions) {
            const txnId = 'txn_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
            await t.run(
              `INSERT INTO finance_transactions (id, documentId, date, description, amount, category)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [txnId, id, txn.date, txn.description, txn.amount, lib('financeCategorize').categorizeTransaction(txn.description)]
            );
          }
        });
      } else if (doc.type === 'id_document' || doc.type === 'proof_of_address') {
        const buffer = Buffer.from(doc.fileData, 'base64');
        const { text } = await lib('identityOcr').extractTextFromDocument(buffer, doc.mimeType);
        const parsed = lib('identityParse').parseIdentityDocument(text, doc.type);
        await db.run(
          `UPDATE finance_documents SET extractedName = ?, extractedIdNumber = ?, extractedAddress = ?, extractedPhone = ? WHERE id = ?`,
          [parsed.name || '', parsed.idNumber || '', parsed.address || '', parsed.phone || '', id]
        );
      }

      await db.run("UPDATE finance_documents SET status = 'extracted' WHERE id = ?", [id]);
    } catch (err) {
      console.error(`Failed to process finance document ${id}:`, err);
      await db.run(
        "UPDATE finance_documents SET status = 'failed', errorMessage = ? WHERE id = ?",
        [String(err.message || err), id]
      );
    }
  }

  app.get('/api/finance/summary/:customer', requireAuth, async (req, res) => {
    const customer = req.params.customer;
    try {
      const categories = await db.all(
        `SELECT t.category as category, SUM(ABS(t.amount)) as total, COUNT(*) as count
         FROM finance_transactions t
         JOIN finance_documents d ON d.id = t.documentId
         WHERE d.customer = ? AND d.ownerId = ?
         GROUP BY t.category
         ORDER BY total DESC`,
        [customer, req.userId]
      );
      const documents = await db.all(
        `SELECT id, name, type, status, uploadedAt FROM finance_documents WHERE customer = ? AND ownerId = ? ORDER BY uploadedAt DESC`,
        [customer, req.userId]
      );
      res.json({ categories, documents });
    } catch (err) {
      console.error('Failed to build finance summary:', err);
      res.status(500).json({ error: 'Failed to load finance summary.' });
    }
  });

  // -------------------------------------------------------------------------
  // Prefs API
  // -------------------------------------------------------------------------
  app.get('/api/prefs', requireAuth, async (req, res) => {
    const rows = await db.all('SELECT data FROM prefs WHERE ownerId = ?', [req.userId]);
    if (rows.length) return res.json(JSON.parse(rows[0].data));
    // No prefs row yet — return null so the front-end uses its own defaults
    res.json(null);
  });

  app.put('/api/prefs', requireAuth, async (req, res) => {
    try {
      await db.tx(async (t) => {
        await t.run('DELETE FROM prefs WHERE ownerId = ?', [req.userId]);
        await t.run('INSERT INTO prefs (ownerId, data) VALUES (?, ?)', [req.userId, JSON.stringify(req.body || {})]);
      });
      res.json({ ok: true });
    } catch (err) {
      console.error('Failed to save prefs:', err);
      res.status(500).json({ error: 'Failed to save preferences.' });
    }
  });

  // -------------------------------------------------------------------------
  // Email notifications
  // -------------------------------------------------------------------------
  let mailer = null;
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    try {
      const nodemailer = require('nodemailer');
      mailer = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT) || 587,
        secure: Number(process.env.SMTP_PORT) === 465,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      });
    } catch (e) {
      console.error('nodemailer not available — run npm install. Loan notification emails are disabled.', e);
    }
  }

  app.post('/api/notify-loan', requireAuth, async (req, res) => {
    const to = (req.body && req.body.to) || process.env.BUSINESS_EMAIL;
    const loan = req.body && req.body.loan;
    if (!to) return res.status(400).json({ ok: false, error: 'No recipient email configured. Set one in Settings, or set BUSINESS_EMAIL on the server.' });
    if (!loan) return res.status(400).json({ ok: false, error: 'Missing loan details.' });
    if (!mailer) return res.status(503).json({ ok: false, error: 'Email is not configured on this server (SMTP_HOST/SMTP_USER/SMTP_PASS).' });

    const subject = `New loan — ${loan.customer} — R${loan.principal} (review & confirm)`;
    const text =
`A new loan was just added to TrackLend.

Customer name: ${loan.customer}
Amount borrowed: R${loan.principal}
Interest amount: R${loan.interest}
Total due: R${loan.totalDue}
Date issued: ${loan.date}
Repayment date: ${loan.repaymentDate || '—'}

Removal password: ${loan.password}
(Keep this safe — it's required to delete this loan from TrackLend later.)`;

    try {
      await mailer.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to, subject, text,
        priority: 'high',
        headers: { 'X-Priority': '1', 'X-MSMail-Priority': 'High', 'Importance': 'high' }
      });
      res.json({ ok: true });
    } catch (err) {
      console.error('Failed to send loan notification email:', err);
      res.status(500).json({ ok: false, error: 'Failed to send email.' });
    }
  });

  app.post('/api/notify', requireAuth, async (req, res) => {
    const { to, subject, text } = req.body || {};
    if (!to) return res.status(400).json({ ok: false, error: 'No recipient email configured. Set one in Settings.' });
    if (!subject || !text) return res.status(400).json({ ok: false, error: 'Missing subject or message.' });
    if (!mailer) return res.status(503).json({ ok: false, error: 'Email is not configured on this server (SMTP_HOST/SMTP_USER/SMTP_PASS).' });

    try {
      await mailer.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text });
      res.json({ ok: true });
    } catch (err) {
      console.error('Failed to send notification email:', err);
      res.status(500).json({ ok: false, error: 'Failed to send email.' });
    }
  });

  // -------------------------------------------------------------------------
  // SPA fallback — send index.html for any route the static middleware
  // didn't match, so client-side routing (login, signup pages) works.
  // -------------------------------------------------------------------------
  app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TrackLend running at http://localhost:${PORT}`);
  });
})();

ready.catch(err => { console.error('Failed to start:', err); process.exit(1); });
