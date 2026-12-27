# MyTalantaTickets — setup guide

## 1. Get it running on Replit

1. Go to replit.com, sign in, and click **Create App** → **Import from a folder / Upload files** (or create a blank Node.js Repl and upload these files into it).
2. Upload all the files here (`server.js`, `package.json`, `public/index.html`, `.env.example`).
3. In Replit's **Shell** tab, run:
   ```
   npm install
   ```
4. Click **Run**. Replit will start the server and give you a live preview URL (something like `https://mytalantatickets.yourname.repl.co`).
5. Open that URL — you should see the site, be able to sign up, log in, pick a seat, and "pay" (in test mode, payment completes instantly so you can test the whole flow).

## 2. Turning on real payments

Right now there are no real payment credentials, so checkout runs in **test mode** — any seat you book is marked paid instantly, with no real money moving. This lets you build and demo the whole flow first.

### M-Pesa (Safaricom Daraja)
1. Create a free account at https://developer.safaricom.co.ke
2. Create a new app to get a **Consumer Key** and **Consumer Secret**.
3. Start with the **Sandbox** environment (fake money, real flow) before asking Safaricom to go live — going live requires your own registered till/paybill number and business verification.
4. In Replit, go to the **Secrets** tab (lock icon) and add: `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_CALLBACK_URL` (your live Replit URL + `/api/mpesa/callback`).
5. The `initiateMpesaSTKPush` function in `server.js` has comments showing exactly what the real Daraja call needs — I can fill this in fully with you once you have sandbox keys, since the request/response shape is specific to Daraja.

### Card (Stripe)
1. Create a free account at https://dashboard.stripe.com
2. Copy your **test** Secret Key from the API keys page.
3. In Replit Secrets, add `STRIPE_SECRET_KEY`.
4. Card payments will then create a real (test-mode) Stripe Payment Intent — Stripe gives you test card numbers (like `4242 4242 4242 4242`) to simulate a full charge with no real money.
5. Switch to Stripe's **live** key only once you've registered a real Stripe business account.

**Important:** I can't create these developer/merchant accounts for you — both Safaricom and Stripe require your own identity/business verification. But once you have sandbox keys, tell me and I'll wire up the remaining pieces (the Daraja OAuth call and Stripe webhook verification) with you.

## 3. Buying a domain (mytalantatickets.com)

1. Check availability and buy it through a registrar — easy options:
   - **Namecheap** (namecheap.com) — straightforward, good prices
   - **Truehost** or **Kenya Web Experts** — Kenyan registrars, useful if you also want local support/payment in KSh
   - **GoDaddy** — widely used, slightly pricier
2. Search `mytalantatickets.com`, add it to cart, and complete checkout (you'll need an email, address, and a card or local payment option depending on the registrar).
3. Once purchased, point the domain at Replit:
   - In Replit, open your Repl's **Deployments** tab and deploy it (Replit's free tier runs on a `*.repl.co` URL; for a custom domain you may need Replit's paid "Reserved VM" or "Autoscale" deployment).
   - In your domain registrar's DNS settings, add the CNAME/A record Replit's deployment screen gives you.
   - DNS changes can take a few hours to a day to fully take effect.

## What's already built
- Sign up / log in (passwords hashed, sessions via cookies)
- Seat map pulled from a real SQLite database (standard / reserved / legends box tiers)
- Seat selection → checkout modal → M-Pesa or card choice
- "My bookings" view per logged-in user
- Payment layer scaffolded for both M-Pesa and Stripe, running in safe test mode until you add real credentials
