# Dashboard

`node build.mjs` bundles `src/` (React + the shared engine/scorer from `../offchain/src`) into one self-contained file: `dist/index.html`.

- **Simulation**: runs the protocol model in the browser, using the same math and rules as the program.
- **Devnet**: reads the live Pool account over RPC, and events, scores and watchdog alerts from Supabase (read-only).

Build: `cd offchain && npm install && npm run build:dashboard` (it uses offchain/node_modules). Host `dist/` on any free static host. It installs as an app on Android and Seeker.
