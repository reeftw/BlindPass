# BlindPass

BlindPass is a privacy-preserving age-verification prototype. The passport or ID card is read in the browser (MRZ OCR with Tesseract.js), so no identity data or images are sent to the server, and only an over-18 result is stored. It uses Node.js, Express, WebAuthn passkeys and Supabase.

## Live demo

The deployed version is at [blindpass.onrender.com](https://blindpass.onrender.com). **For the site to work as expected, open the verifier page: [blindpass.onrender.com/verifier.html](https://blindpass.onrender.com/verifier.html)**, where the flow starts.

The first load can take about a minute because the Render free tier sleeps after 15 minutes of inactivity. Please test with synthetic documents only (for example MIDV-2020 images), never a real ID.

## Running locally

Requires Node.js 18 or later and npm.

```bash
git clone https://github.com/reeftw/BlindPass.git
cd BlindPass
npm install
cp .env.example .env      # Windows: copy .env.example .env
npm test
npm start
```

Fill in `.env` with your own values (Supabase URL and service-role key, session secret, and Google/Microsoft OAuth client IDs). The real `.env` files are not in this repository for security reasons; only `.env.example` is. The Supabase tables are created by the SQL files in `supabase/migrations/`, run in filename order.

The app then runs at <http://localhost:3000>, and the verifier page is at <http://localhost:3000/verifier.html>.

## Testing on a phone with ngrok

Phone cameras and passkeys need HTTPS, so a local server can be exposed with [ngrok](https://ngrok.com). With the server running:

```bash
ngrok http 3000
```

Set `APP_ORIGIN`, `RP_ID` and `ALLOWED_RETURN_ORIGINS` in `.env` to the https address and hostname ngrok prints, restart `npm start`, and open that address on the phone. ngrok addresses are temporary and change each time, so the ones in the dissertation screenshots will not work.

## Benchmarks

The `bench/` folder holds the OCR benchmark results. `scripts/prepare-midv2020-frames.js` straightens and crops [MIDV-2020](http://l3i-share.univ-lr.fr/MIDV2020/midv2020.html) scans into app-sized frames, and `scripts/benchmark-app-pipeline.js` runs the benchmark on them. The full dataset is not included because of its size.

## Project layout

- `public/` browser code (OCR, MRZ validation, viewfinder cropping, verifier page)
- `server/` and `server.js` backend (sessions, passkeys, wallet, verification)
- `supabase/migrations/` database schema
- `test/` automated tests
- `render.yaml` Render deployment configuration
