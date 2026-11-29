# Runway: step-by-step guide (zip → submission)

Everything here is **free**: devnet SOL from the faucet, a test USDC mint you create yourself, and free tiers of Supabase, Firecrawl, ElevenLabs and Groq/Gemini. Every paid-API feature has a free fallback, so the project still works with no keys at all.

Time budget: Phase 1–3 ≈ 2 h · Phase 4–5 ≈ 3 h · Phase 6–8 ≈ 4 h · Phase 9 ≈ 3 h.

---

## Phase 0: Create free accounts (15 min, do it while things install)

| Service | Used for | Sign up | What to copy |
|---|---|---|---|
| GitHub | Faucet login, code hosting, free website hosting | github.com | — |
| Supabase | Indexer database + live feed (Supabase track) | supabase.com → New project | Project URL, `anon` key, `service_role` key |
| Firecrawl | Website due diligence (Firecrawl track) | firecrawl.dev | API key (`fc-...`) |
| ElevenLabs | Voice briefings and alerts (ElevenLabs track) | elevenlabs.io | API key |
| Groq *(optional)* | LLM explanation for the agent | console.groq.com | API key |

---

## Phase 1: Set up your computer (Windows → WSL; Mac/Linux skip to 1.2)

**1.1 Windows only:** open PowerShell **as Administrator**:
```powershell
wsl --install -d Ubuntu
```
Restart, open **Ubuntu** from the Start menu and create a username and password. **Run every command below inside Ubuntu**, not PowerShell.

**1.2 Install Rust, Solana CLI, Anchor and Node in one go** (the official Solana installer):
```bash
curl --proto '=https' --tlsv1.2 -sSfL https://solana-install.solana.workers.dev | bash
```
Close and reopen the terminal, then:
```bash
avm install 0.31.1 && avm use 0.31.1
rustc --version && solana --version && anchor --version && node --version
```
You need `anchor-cli 0.31.1` and Node 20 or newer. If Node is missing: `curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs`.

**1.3 Wallet and devnet:**
```bash
solana-keygen new          # press Enter for no passphrase; skip if you already have ~/.config/solana/id.json
solana config set --url devnet
solana address             # copy this
```
Get **5 devnet SOL** for free at **faucet.solana.com** (sign in with GitHub; repeat if needed). Deploying the program needs about 3–4 SOL. Check with `solana balance`.

---

## Phase 2: Extract the zip

```bash
sudo apt install -y unzip
cp /mnt/c/Users/<YOUR_WINDOWS_NAME>/Downloads/runway.zip ~/     # Mac/Linux: just use your Downloads path
cd ~ && unzip runway.zip && cd runway
ls     # Anchor.toml  GUIDE.md  README.md  SECURITY.md  agent-site  crates  dashboard  offchain  programs  supabase
```
Keep the project inside the Linux home folder (`~/runway`), not under `/mnt/c`. It builds about 10× faster there.

---

## Phase 3: Prove everything works offline (20 min)

```bash
cd ~/runway/crates/runway-math && cargo test          # expect: 15 passed
cd ~/runway/offchain && npm install && npm test        # expect: 41 pass, 0 fail
npm run demo                                           # the whole story in the terminal
npm run build:dashboard                                # rebuilds dashboard/dist
```
Open the dashboard: `explorer.exe ../dashboard/dist` (Windows), then double-click `index.html`. Click through the 7 steps. This is your fallback demo if devnet misbehaves.

---

## Phase 4: Build and deploy the Solana program (1–2 h)

```bash
cd ~/runway
anchor keys sync        # writes YOUR program ID into lib.rs and Anchor.toml
anchor build
```
**If `anchor build` prints errors, copy the full error text and paste it to Claude.** The program was written without access to a compiler, so a few small fixes are likely on the first build.

After it builds:
```bash
anchor build                                     # again, after keys sync
ls -la target/deploy/runway.so                   # program binary
solana balance                                   # need ~4 SOL
anchor deploy --provider.cluster devnet
```
Save the printed **Program Id**, and open it on explorer.solana.com (switch to Devnet) to confirm.

---

## Phase 5: Run the full story on devnet (1.5 h)

```bash
cd ~/runway/offchain
cp .env.example .env
npm run devnet -- setup           # creates demo keys, a free test-USDC mint, funds wallets
```
Copy the printed mint into `.env` as `USDC_MINT=...`, then:

```bash
npm run devnet -- init                    # creates config + pool, registers 2 suppliers
npm run devnet -- deposit 200000          # lender funds the pool (5% of it = max per agent)
npm run devnet -- pda atlas               # prints Atlas's credit-line PDA + the POOL address (save both)
```

**5.1 Atlas's public website (Firecrawl track).** In `~/runway/agent-site/pricing.html` and `docs.html`, replace `REPLACE_WITH_ATLAS_CREDIT_LINE_PDA` with the line PDA. Host the folder for free:
- **Netlify Drop:** open app.netlify.com/drop and drag the `agent-site` folder in. On Windows, find it at `\\wsl$\Ubuntu\home\<you>\runway\agent-site`.
- Put the URL in `.env`: `AGENT_SITE=https://xxxx.netlify.app` and add `FIRECRAWL_API_KEY=fc-...`.

**5.2 Underwrite the agents.**
```bash
npm run devnet -- open atlas 2500         # Firecrawl crawls the site; expect "Public docs list the credit line"
AGENT_SITE= npm run devnet -- open mirage 2500   # expect: DECLINED (fake revenue + scam website fixture)
AGENT_SITE= npm run devnet -- open nova 100
npm run devnet -- state                   # shows limits
```

**5.3 The agent borrows on its own (Agentic track).**
```bash
npm run agent                             # Atlas decides, explains, and calls draw itself
npm run devnet -- settle atlas 0 1000     # supplier + agent co-sign usage of $1,000
npm run devnet -- close-draw atlas 0      # unused funds go back to the POOL
npm run devnet -- attack-unapproved atlas # expect: REJECTED as expected
```
Optional: add `LLM_API_KEY` (Groq) to `.env` and run `npm run agent` again to get an LLM-written explanation.

**5.4 Revenue repays the loan (x402).** Open a second terminal:
```bash
cd ~/runway/offchain && AGENT=atlas npm run seller            # x402 endpoint, payTo = credit line
```
In the first terminal:
```bash
SELLER=http://localhost:4021/research CALLS=20 npm run buyers  # 20 paid x402 calls into the lockbox
npm run devnet -- revenue atlas 300                            # a bigger simulated payment
npm run devnet -- sweep atlas                                  # lenders paid first
npm run devnet -- state
```

**5.5 Nova cheats; watchdog + default.**
```bash
npm run devnet -- draw nova 100 supplier-data
npm run devnet -- settle nova 0 100 supplier-data
npm run devnet -- close-draw nova 0
AGENT=nova PORT=4022 DIVERT=1 npm run seller        # terminal 2: payTo now points at Nova's own wallet
BORROWERS='[{"name":"nova","endpoint":"http://localhost:4022/research"}]' npm run watchdog   # terminal 3 → FROZE nova
```
Demo durations are short: the term is 10 minutes and the grace period 5 minutes. After 10 minutes run `npm run devnet -- late nova` (if it isn't already frozen); after 15 minutes run `npm run devnet -- default nova`.

**Save every explorer link these commands print.** They're proof for the judges.

---

## Phase 6: Supabase (Supabase track, 45 min)

1. In Supabase: **SQL Editor** → paste all of `supabase/schema.sql` → **Run**.
2. In `.env`: `SUPABASE_URL=` and `SUPABASE_SERVICE_KEY=` (the service_role key).
3. Run:
```bash
npm run events                                   # terminal: streams program events into Supabase (leave running)
AGENTS='["<atlas agent address from pda>"]' npm run indexer
AGENT=atlas npm run score                        # scores from Supabase data, signs, stores
```
4. Dashboard → **Devnet** tab → paste the RPC URL, **pool address**, Supabase URL and **anon** key (never the service key) → **Connect**. The live pool, scores, alerts and program log appear.

---

## Phase 7: ElevenLabs voice (ElevenLabs track, 15 min)

- Dashboard → **Settings** → paste your ElevenLabs key → **Test voice**. Then click **Hear pool briefing**. During steps 6–7 the voice announces the freeze and the default.
- From devnet state: `ELEVENLABS_API_KEY=... npm run voice` saves `briefing.mp3`.
- With no key, the browser's built-in voice is used, so the feature never breaks.

---

## Phase 8: Put the dashboard online + Seeker app (Seeker track, 1–2 h)

1. **Host for free:** drag `dashboard/dist` into app.netlify.com/drop. You get an `https://...netlify.app` link. Put this link in your submission.
2. **Install on Android / Seeker:** open the link in Chrome on the phone → ⋮ → **Install app**. It installs with the Runway icon (it's a PWA).
3. *Optional, for the Solana dApp Store:* wrap it as an APK with Bubblewrap:
   ```bash
   npm i -g @bubblewrap/cli
   bubblewrap init --manifest https://<your-site>/manifest.webmanifest
   bubblewrap build        # produces app-release-signed.apk
   ```
   Then follow docs.solanamobile.com → "Publishing a PWA" to submit to the dApp Store. If time is short, submit the installable PWA and a phone screen recording.

---

## Phase 9: Demo video, pitch, submission (3 h)

### 3-minute video script

| Time | Show | Say |
|---|---|---|
| 0:00 | Title + dashboard | "AI agents on Solana already earn real money over x402. None of them can get working capital. Runway fixes that." |
| 0:15 | Step 2, Mirage selected | "Mirage claims $37k of revenue. Our scorer traces the money: 97% is self-payment and sybil buyers. Firecrawl finds 'guaranteed returns' and a different payout wallet on its site. Declined." |
| 0:45 | Step 3, Atlas's decision | "Atlas is real. It sees 30,000 unserved calls a day, calculates a 140% return and 12-day payback, and borrows by itself." |
| 1:10 | Step 4 + devnet `attack-unapproved` | "Borrowed money can only go to approved suppliers. Atlas tries to take the cash; the program rejects it." |
| 1:30 | Step 5 ribbons + x402 seller/buyers terminal | "Every x402 payment lands in a lockbox the program controls. Lenders are repaid first, and Atlas's limit doubles." |
| 2:00 | Steps 6–7, voice alert | "Nova redirects its payments. The watchdog freezes it, and the expected loss is booked immediately so no lender can run first. At the deadline, the waterfall covers the loss: bond, reserve, insurance." |
| 2:30 | Devnet tab + explorer links + phone | "All of this runs on Solana devnet, with Supabase live data, ElevenLabs voice, and an installable mobile app." |
| 2:45 | SECURITY.md | "13 attacks modelled, 41 tests, fuzzing that found and fixed a real double-repayment bug. Runway: credit for the agent economy." |

### Submission text per track (adapt)
- **Overall / DeFi:** a new credit primitive (lending against verified on-chain cash flow), purpose-bound draws, a structural lockbox, loss waterfall, timelocked admin.
- **Agentic:** agents borrow and repay autonomously, with auditable rules and LLM review that can veto but never overspend. The watchdog is a second agent.
- **Supabase:** indexer, signed-score audit trail, live program-event stream, RLS read-only dashboard.
- **Firecrawl:** website due diligence on borrowers and suppliers. It verifies the published payTo and detects scam language.
- **ElevenLabs:** spoken pool briefings and real-time default and freeze alerts for lenders.
- **Seeker:** installable mobile lender app (PWA → APK via Bubblewrap).
- **Pollar / Byte:** not targeted. Pollar might fit once you know what it does; Byte is for games.

Submit with **at least 4 hours** to spare. Include: GitHub repo link, program ID, dashboard URL, video, and explorer links.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `anchor build` errors | Paste the full output to Claude. |
| `Error: Account ... insufficient funds` on deploy | Get more devnet SOL at faucet.solana.com. |
| `Cannot find module '../target/idl/runway.json'` | Run the scripts from `~/runway/offchain` after `anchor build`. |
| IDL account names differ (e.g. `accountsPartial` key not found) | Open `target/idl/runway.json` and match the name, or paste the error to Claude. |
| `ScoreExpired` | Scores are valid for 900 slots (~6 min). Re-run `open`. |
| `ExceedsLimit` | Check `npm run devnet -- state` and draw less. |
| `GraceActive` / `NotPastDue` | Wait for the demo deadline (10 + 5 minutes). |
| Firecrawl quota used up | Leave `FIRECRAWL_API_KEY` empty; plain fetch takes over automatically. |
| ElevenLabs error in the dashboard | It falls back to the browser voice; check the key or remaining credits. |
| Dashboard Devnet tab empty | Use the **anon** key, run `npm run events`, and check the pool address. |
