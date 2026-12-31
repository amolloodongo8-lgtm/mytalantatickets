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
const axios = require('axios');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const TEST_MODE = !process.env.MPESA_CONSUMER_KEY && !process.env.STRIPE_SECRET_KEY;

// ---------- Simple JSON-file "database" ----------
// No native build step required (unlike better-sqlite3), so this deploys
// cleanly on any host. Good for a demo/project; swap for a real DB later if needed.
const DB_FILE = path.join(__dirname, 'db.json');

function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    const seats = [];
    let id = 1;
    for (let i = 1; i <= 40; i++) seats.push({ id: id++, section: 'standard', label: 'S' + i, price_ksh: 1000, status: 'available' });
    for (let i = 1; i <= 20; i++) seats.push({ id: id++, section: 'reserved', label: 'R' + i, price_ksh: 2800, status: 'available' });
    for (let i = 1; i <= 5; i++) seats.push({ id: id++, section: 'legends_box', label: 'L' + i, price_ksh: 15000, status: 'available' });
    const initial = { users: [], seats, bookings: [], nextUserId: 1, nextBookingId: 1 };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function saveDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

let db = loadDB();

// ---------- Middleware ----------
app.use(express.json());
app.use(express.static(__dirname));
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

  const existing = db.users.find(u => u.email === email);
  if (existing) return res.status(409).json({ error: 'An account with that email already exists.' });

  const hash = bcrypt.hashSync(password, 10);
  const user = { id: db.nextUserId++, name, email, phone: phone || null, password_hash: hash };
  db.users.push(user);
  saveDB(db);

  req.session.userId = user.id;
  res.json({ id: user.id, name, email });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  const user = db.users.find(u => u.email === email);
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
  const user = db.users.find(u => u.id === req.session.userId);
  res.json({ user: user ? { id: user.id, name: user.name, email: user.email } : null });
});

// ---------- Seats ----------
app.get('/api/seats', (req, res) => {
  res.json({ seats: db.seats });
});

// Hold a seat (reserve for checkout, 10-minute hold in a real build — kept simple here)
app.post('/api/seats/:id/hold', requireLogin, (req, res) => {
  const seat = db.seats.find(s => s.id === Number(req.params.id));
  if (!seat) return res.status(404).json({ error: 'Seat not found.' });
  if (seat.status !== 'available') return res.status(409).json({ error: 'That seat is no longer available.' });
  seat.status = 'held';
  saveDB(db);
  res.json({ ok: true });
});

// ---------- Checkout / Payments ----------
// Kick off a booking + payment. method: 'mpesa' | 'card'
app.post('/api/checkout', requireLogin, async (req, res) => {
  const { seatId, method, phone } = req.body; // phone required for M-Pesa STK push
  const seat = db.seats.find(s => s.id === Number(seatId));
  if (!seat || seat.status === 'sold') return res.status(409).json({ error: 'Seat unavailable.' });

  const bookingId = db.nextBookingId++;
  const booking = { id: bookingId, user_id: req.session.userId, seat_id: seat.id, payment_method: method, payment_status: 'pending', payment_ref: null, created_at: new Date().toISOString() };
  db.bookings.push(booking);
  saveDB(db);

  if (TEST_MODE) {
    // No real credentials configured — simulate instant success so the flow is fully testable.
    booking.payment_status = 'paid';
    booking.payment_ref = 'TEST-' + bookingId;
    seat.status = 'sold';
    saveDB(db);
    return res.json({ bookingId, status: 'paid', mode: 'test' });
  }

  try {
    if (method === 'mpesa') {
      const ref = await initiateMpesaSTKPush({ phone, amount: seat.price_ksh, bookingId });
      booking.payment_ref = ref;
      saveDB(db);
      return res.json({ bookingId, status: 'pending', message: 'Check your phone to complete the M-Pesa payment.' });
    } else if (method === 'card') {
      const clientSecret = await createStripePaymentIntent({ amount: seat.price_ksh, bookingId });
      return res.json({ bookingId, status: 'pending', clientSecret });
    }
    return res.status(400).json({ error: 'Unknown payment method.' });
  } catch (err) {
    booking.payment_status = 'failed';
    saveDB(db);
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
  const rows = db.bookings
    .filter(b => b.user_id === req.session.userId)
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .map(b => {
      const seat = db.seats.find(s => s.id === b.seat_id) || {};
      return { id: b.id, payment_status: b.payment_status, payment_method: b.payment_method, section: seat.section, label: seat.label, price_ksh: seat.price_ksh };
    });
  res.json({ bookings: rows });
});

app.listen(PORT, () => {
  console.log(`MyTalantaTickets running on port ${PORT}`);
  console.log(TEST_MODE ? 'Running in TEST MODE (no real payment credentials found).' : 'Live payment credentials detected.');
});
