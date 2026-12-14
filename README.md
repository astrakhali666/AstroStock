# AstroStock
1. Install Node 22 or newer.
2. `npm install`
3. Copy `.env.example` to `.env` (optional for a first run).
4. `npm start`, then open http://localhost:3000

Live prices: put a free key from finnhub.io in FINNHUB_KEY.
Emailed codes: fill in SMTP_* (for Gmail: smtp.gmail.com, 465, and an app password).
Accounts are stored in users.json. Before putting this online, serve it over HTTPS and set NODE_ENV=production.
