// MyTalantaTickets — server.js
// Express + SQLite backend: login, seat booking, and M-Pesa/card checkout.
//
// PAYMENTS: Both M-Pesa (Safaricom Daraja) and card (Stripe) need YOUR OWN
// developer/merchant credentials, set as environment variables (see .env.example).
// Without them, this runs in TEST MODE: bookings are marked "paid" instantly
// so you can build and demo the full flow before connecting real payments.

require('dotenv').config();
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const axios = require('axios');
const path = require('path');

const app = express();
const db = new Database('tickets.db');

const PORT = process.env.PORT || 3000;
const TEST_MODE = !process.env.MPESA_CONSUMER_KEY && !process.env.STRIPE_SECRET_KEY;

// ---------- DB setup ----------
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  phone TEXT,
  password_hash TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS seats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  section TEXT NOT NULL,       -- 'standard' | 'reserved' | 'legends_box'
  label TEXT NOT NULL,         -- e.g. 'A12'
  price_ksh INTEGER NOT NULL,
  status TEXT DEFAULT 'available'  -- 'available' | 'held' | 'sold'
);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  seat_id INTEGER NOT NULL,
  payment_method TEXT,         -- 'mpesa' | 'card'
  payment_status TEXT DEFAULT 'pending', -- 'pending' | 'paid' | 'failed'
  payment_ref TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (seat_id) REFERENCES seats(id)
);
`);

// Seed seats once
const seatCount = db.prepare('SELECT COUNT(*) AS c FROM seats').get().c;
if (seatCount === 0) {
  const insert = db.prepare('INSERT INTO seats (section, label, price_ksh) VALUES (?, ?, ?)');
  const seedMany = db.transaction(() => {
    for (let i = 1; i <= 40; i++) insert.run('standard', 'S' + i, 1000);
    for (let i = 1; i <= 20; i++) insert.run('reserved', 'R' + i, 2800);
    for (let i = 1; i <= 5; i++) insert.run('legends_box', 'L' + i, 15000);
  });
  seedMany();
}

// ---------- Middleware ----------
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 * 7 }
}));

function requireLogin(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Please log in first.' });
  next();
}

// ---------- Auth ----------
app.post('/api/register', (req, res) => {
  const { name, email, phone, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required.' });

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return res.status(409).json({ error: 'An account with that email already exists.' });

  const hash = bcrypt.hashSync(password, 10);
  const result = db.prepare('INSERT INTO users (name, email, phone, password_hash) VALUES (?, ?, ?, ?)')
    .run(name, email, phone || null, hash);

  req.session.userId = result.lastInsertRowid;
  res.json({ id: result.lastInsertRowid, name, email });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }
  req.session.userId = user.id;
  res.json({ id: user.id, name: user.name, email: user.email });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  if (!req.session.userId) return res.json({ user: null });
  const user = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(req.session.userId);
  res.json({ user });
});

// ---------- Seats ----------
app.get('/api/seats', (req, res) => {
  const seats = db.prepare('SELECT * FROM seats ORDER BY section, id').all();
  res.json({ seats });
});

// Hold a seat (reserve for checkout, 10-minute hold in a real build — kept simple here)
app.post('/api/seats/:id/hold', requireLogin, (req, res) => {
  const seat = db.prepare('SELECT * FROM seats WHERE id = ?').get(req.params.id);
  if (!seat) return res.status(404).json({ error: 'Seat not found.' });
  if (seat.status !== 'available') return res.status(409).json({ error: 'That seat is no longer available.' });
  db.prepare("UPDATE seats SET status = 'held' WHERE id = ?").run(seat.id);
  res.json({ ok: true });
});

// ---------- Checkout / Payments ----------
// Kick off a booking + payment. method: 'mpesa' | 'card'
app.post('/api/checkout', requireLogin, async (req, res) => {
  const { seatId, method, phone } = req.body; // phone required for M-Pesa STK push
  const seat = db.prepare('SELECT * FROM seats WHERE id = ?').get(seatId);
  if (!seat || seat.status === 'sold') return res.status(409).json({ error: 'Seat unavailable.' });

  const booking = db.prepare(
    'INSERT INTO bookings (user_id, seat_id, payment_method, payment_status) VALUES (?, ?, ?, ?)'
  ).run(req.session.userId, seat.id, method, 'pending');
  const bookingId = booking.lastInsertRowid;

  if (TEST_MODE) {
    // No real credentials configured — simulate instant success so the flow is fully testable.
    db.prepare("UPDATE bookings SET payment_status = 'paid', payment_ref = ? WHERE id = ?")
      .run('TEST-' + bookingId, bookingId);
    db.prepare("UPDATE seats SET status = 'sold' WHERE id = ?").run(seat.id);
    return res.json({ bookingId, status: 'paid', mode: 'test' });
  }

  try {
    if (method === 'mpesa') {
      const ref = await initiateMpesaSTKPush({ phone, amount: seat.price_ksh, bookingId });
      db.prepare("UPDATE bookings SET payment_ref = ? WHERE id = ?").run(ref, bookingId);
      return res.json({ bookingId, status: 'pending', message: 'Check your phone to complete the M-Pesa payment.' });
    } else if (method === 'card') {
      const clientSecret = await createStripePaymentIntent({ amount: seat.price_ksh, bookingId });
      return res.json({ bookingId, status: 'pending', clientSecret });
    }
    return res.status(400).json({ error: 'Unknown payment method.' });
  } catch (err) {
    db.prepare("UPDATE bookings SET payment_status = 'failed' WHERE id = ?").run(bookingId);
    return res.status(500).json({ error: 'Payment could not be started: ' + err.message });
  }
});

// M-Pesa Daraja callback — Safaricom calls this once the customer completes/declines the STK push
app.post('/api/mpesa/callback', (req, res) => {
  // Real implementation: verify the payload, find the booking by CheckoutRequestID (stored in payment_ref),
  // then mark it paid/failed and update the seat status. Requires MPESA_* env vars — see .env.example.
  res.json({ received: true });
});

// Stripe webhook — Stripe calls this once a card payment succeeds/fails
app.post('/api/stripe/webhook', (req, res) => {
  // Real implementation: verify the Stripe signature, then mark the booking paid/failed.
  res.json({ received: true });
});

async function initiateMpesaSTKPush({ phone, amount, bookingId }) {
  // Requires: MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY, MPESA_CALLBACK_URL
  // 1. Get an OAuth token from Safaricom
  // 2. Call the Lipa Na M-Pesa Online (STK push) endpoint
  // Left as a guided stub — fill in once you have Daraja sandbox or production credentials.
  throw new Error('M-Pesa credentials not configured yet.');
}

async function createStripePaymentIntent({ amount, bookingId }) {
  // Requires: STRIPE_SECRET_KEY
  const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  const intent = await stripe.paymentIntents.create({
    amount: amount * 100, // Stripe uses the smallest currency unit; adjust if not using KES on Stripe
    currency: 'kes',
    metadata: { bookingId: String(bookingId) }
  });
  return intent.client_secret;
}

// ---------- My tickets ----------
app.get('/api/my-bookings', requireLogin, (req, res) => {
  const rows = db.prepare(`
    SELECT b.id, b.payment_status, b.payment_method, s.section, s.label, s.price_ksh
    FROM bookings b JOIN seats s ON s.id = b.seat_id
    WHERE b.user_id = ?
    ORDER BY b.created_at DESC
  `).all(req.session.userId);
  res.json({ bookings: rows });
});

app.listen(PORT, () => {
  console.log(`MyTalantaTickets running on port ${PORT}`);
  console.log(TEST_MODE ? 'Running in TEST MODE (no real payment credentials found).' : 'Live payment credentials detected.');
});
