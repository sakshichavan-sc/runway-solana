# Runway

**Working capital for AI agents, repaid from their own x402 revenue.**

## Live on Solana devnet

- Program: `HNA9Mk7mToStntC48guzGfgSape91NYrcKDHniqU9Gk4`
- Pool: `25ezSpgP6Rf4LEwVuMfgQUrEtiJrBCrn1Me5fS14Rsz5`
- Atlas credit line: `3AbnJ7ZmAYZm2timCzQNgE7aFVLZWALz5nj57mgUEaxo`
- Live dashboard: https://sakshichavan-sc.github.io/runway-solana/
- Explorer: https://explorer.solana.com/address/HNA9Mk7mToStntC48guzGfgSape91NYrcKDHniqU9Gk4?cluster=devnet

Full lifecycle run on devnet: agent approved, wash-trader declined, autonomous draw, theft rejected, lockbox repayment, re-score to Tier A, cheater frozen, early default blocked, default with $0 lender losses.

AI agents on Solana already earn real USDC by selling research, inference and data over x402. None of them can borrow against that income. Banks won't lend to software, and over-collateralized DeFi loans make no sense for an agent with no assets.

Runway is a lending pool for agents that have verifiable revenue:

- **Scored on real cash flow.** A deterministic scorer reads the agent's x402 income and its payers' funding graph. It strips out self-payments, sybil buyers and circular flows, then signs a score that the program verifies on-chain (Ed25519 introspection).
- **Purpose-bound credit.** Borrowed USDC never reaches the agent. A draw goes into escrow that can only pay an approved supplier, such as compute, inference or data. Unused funds return to the pool.
- **Repaid by construction.** The agent's x402 `payTo` is its credit-line PDA. Revenue lands in a program-owned lockbox, and a permissionless `sweep` pays lenders first.
- **Defaults handled by rules.** Late lines have all their revenue seized. A missed on-chain deadline runs a strict loss waterfall: lockbox → bond → reserve → insurance → lenders.

## What's inside, by prize track

| Track | What Runway does with it |
|---|---|
| **Best Overall / DeFi** | A new credit primitive: lending against verified on-chain cash flow, with purpose-bound draws, a structural lockbox, a loss waterfall and timelocked admin. |
| **Agentic** | Agents decide, borrow and repay on their own (`src/agent.ts`). The rules are auditable, and an optional LLM review can veto a loan but never raise it. The watchdog is a second agent. |
| **Supabase** | Payment indexer, funding graph, signed-score audit trail, live program-event stream, read-only RLS for the dashboard. |
| **Firecrawl** | Website due diligence on borrowers and suppliers. It checks the business is real, that the published `payTo` is the credit line, and scans for scam/exploit language (`src/diligence.ts`). |
| **ElevenLabs** | Spoken pool briefings and real-time freeze/default alerts for lenders (`src/voice.ts`). Falls back to browser speech with no key. |
| **Seeker** | The dashboard is an installable PWA (manifest, icons, service worker), packaged as an APK with Bubblewrap. |

All of it runs on free tiers, and every API has a free fallback. Step-by-step instructions: **GUIDE.md**.

## Demo

Open `dashboard/dist/index.html` and click through the seven scenario steps:

1. Lenders fund the pool.
2. Three agents apply. **Mirage claims the most revenue ($37k) and is declined**: only $1k survives verification, and Firecrawl finds "guaranteed returns" and a different payout wallet on its website.
3. Atlas decides by itself to borrow $1,680 of compute (140% expected return, 12-day payback). The money goes to the supplier, never to Atlas.
4. Atlas tries to draw to its own wallet. **The program rejects it** (`AccountNotInitialized` / `SupplierNotApproved`).
5. A month of x402 sales repays the loan through the lockbox, and Atlas's limit doubles.
6. Nova points its `payTo` at its own wallet. The watchdog freezes it, and the expected loss is booked immediately.
7. The deadline passes and anyone can trigger default. The loss runs through the waterfall.

Or run the same story in a terminal: `cd offchain && npx tsx scripts/demo-cli.ts`

## Repository

```
programs/runway/          Anchor program: 22 instructions (pool, credit lines, draws, sweep, risk lifecycle, timelocked admin)
crates/runway-math/       Dependency-free risk & accounting math, shared by the program; 15 tests incl. 400k property cases
offchain/src/
  math.ts                 TypeScript port, checked against Rust on 2,000 generated vectors
  scorer.ts               Deterministic credit scorer + anti-wash/sybil rules + reason codes
  diligence.ts            Firecrawl website due diligence (free fetch fallback)
  agent.ts                Autonomous borrowing policy + optional free-LLM review
  voice.ts                ElevenLabs briefings and alerts
  payload.ts              139-byte score payload, Ed25519 signing, precompile ix builder
  engine.ts               Instruction-for-instruction model of the program (powers the dashboard + fuzzing)
  watchdog.ts             x402 payTo / liveness / revenue monitor (freeze only)
  simulate.ts             Deterministic agent economy (honest, wash-trading, young)
offchain/scripts/         devnet.ts (full lifecycle), agent-run.ts, x402-seller.ts, buyer-bots.ts, watchdog-run.ts,
                          indexer.ts, events-listener.ts, score-and-sign.ts, voice-briefing.ts, demo-cli.ts
agent-site/               Atlas's public website for the live Firecrawl check (host free on Netlify/GitHub Pages)
offchain/test/            41 tests: Rust parity, scorer, diligence, agent, voice, attacks, waterfall, 5-seed invariant fuzzing
supabase/schema.sql       Indexer + scores + events + alerts, RLS read-only, realtime
dashboard/                React dashboard + installable PWA (simulation + live devnet modes, voice, settings)
SECURITY.md               Threat model: 13 attacks, defenses, invariants, known limits
```

## Run it

Full walkthrough from unzip to submission: **GUIDE.md**. Quick check with no Solana tools needed:

```bash
cd crates/runway-math && cargo test        # 15 pass
cd ../../offchain && npm i && npm test      # 41 pass
npm run demo                                # the full story in the terminal
```

## Why Solana

- x402 agent payments already settle overwhelmingly on Solana.
- 200 ms slots and sub-cent fees make a sweep after every few payments economical.
- Payment channels (the Foundation's new primitive) fit purpose-bound draws: `draw` can CPI into them with the pool PDA as payer, and the escrow in this repo is the drop-in fallback.

## Business model

A one-time fee per draw (4% / 7% / 12% by tier, plus a utilization surcharge above 70%). 10% of fees fund the insurance pool. Distribution goes through x402 facilitators: any paid API can show its agent a "get an advance" button, the way Shopify offers Capital.

## Status

Hackathon build. The program has not been audited. See SECURITY.md.
