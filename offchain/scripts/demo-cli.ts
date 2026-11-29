/**
 * Runs the full Runway story on the protocol model — no network needed.
 *   npx tsx scripts/demo-cli.ts
 */
import { buildWorld } from "../src/simulate.ts";
import { score } from "../src/scorer.ts";
import { Engine, RunwayError } from "../src/engine.ts";
import { toRaw as U, usdc, TIER_NAMES } from "../src/math.ts";

const w = buildWorld(42);
const e = new Engine();
const say = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const flush = (() => { let i = 0; return () => { for (; i < e.events.length; i++) console.log(`  [${e.events[i].kind}] ${e.events[i].text}`); }; })();

say("1. Lenders fund the pool");
e.fundLender("Lender A", U(250_000)); e.deposit("Lender A", U(250_000));
e.registerSupplier("gpu", "Inference Cloud"); e.registerSupplier("data", "Data Feeds Co"); flush();

say("2. Three agents apply — scorer reads their x402 history");
const scores = Object.fromEntries(w.agents.map((a) => [a.id, score({ agent: a.address, now: w.now, payments: w.payments, wallets: w.wallets, publicFunders: w.publicFunders })]));
for (const a of w.agents) {
  const s = scores[a.id];
  console.log(`  ${a.name.padEnd(16)} gross $${usdc(s.grossRevenue30d, 0).padStart(7)}  verified $${usdc(s.verifiedRevenue30d, 0).padStart(7)}  score ${String(s.score).padStart(4)}  ${s.tier === null ? "DECLINED" : "Tier " + TIER_NAMES[s.tier]}  ${s.flagNames.join(" ")}`);
}
for (const id of ["atlas", "mirage", "nova"]) {
  e.fundAgent(id, U(3_000));
  try { e.openLine(id, scores[id], U(1_000)); } catch (err) { console.log(`  ${id}: ${(err as RunwayError).code}`); }
}
flush();

say("3. Atlas draws credit — money goes to escrow for an approved supplier, never to the agent");
const lim = e.line("atlas").limit;
const d = e.draw("atlas", "gpu", lim);
e.settle(d, (lim * 8n) / 10n); e.closeDraw(d, "atlas"); flush();

say("4. Attack: Atlas tries to send borrowed money to its own wallet");
try { e.draw("atlas", "atlas-wallet", U(100)); } catch (err) { console.log(`  REJECTED on-chain: ${(err as RunwayError).code}`); }

say("5. Revenue arrives over x402 -> lockbox -> permissionless sweep repays lenders first");
for (let day = 0; day < 20 && e.line("atlas").principalOwed + e.line("atlas").feeOwed > 0n; day++) {
  e.receiveRevenue("atlas", U(700)); e.sweep("atlas"); e.advanceDays(1);
}
flush();

say("6. Nova borrows, then switches its x402 payTo to its own wallet");
const nd = e.draw("nova", "data", e.line("nova").limit); e.settle(nd, e.line("nova").limit); e.closeDraw(nd, "nova");
e.line("nova").payToIsLockbox = false; e.receiveRevenue("nova", U(400));
e.freeze("nova", "watchdog: payTo changed"); flush();
e.advance(e.ops.termSlots + e.ops.graceSlots + 1);
e.defaultLine("nova"); flush();

say("7. Final state");
e.checkInvariants();
console.log(`  Pool NAV $${usdc(e.nav())} · share price ${usdc(e.sharePrice(), 4)} · fees $${usdc(e.pool.totalFees)} · insurance $${usdc(e.pool.insurance)} · lender losses $${usdc(e.pool.totalLosses)}`);
console.log("  All accounting invariants hold ✓");
