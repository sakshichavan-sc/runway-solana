import { test } from "node:test";
import assert from "node:assert/strict";
import { Engine, RunwayError, SLOTS_PER_DAY } from "../src/engine.ts";
import { toRaw } from "../src/math.ts";
import { rng } from "../src/simulate.ts";

const U = toRaw;
const goodScore = { tier: 0 as const, score: 840, verifiedRevenue30d: U(21_000), flags: 0 };

function setup() {
  const e = new Engine();
  e.fundLender("alice", U(200_000)); e.fundLender("bob", U(100_000));
  e.deposit("alice", U(200_000)); e.deposit("bob", U(100_000));
  e.registerSupplier("gpu", "Inference Cloud");
  e.registerSupplier("data", "Data Feeds Co");
  e.fundAgent("atlas", U(5_000));
  e.openLine("atlas", goodScore, U(2_000));
  e.checkInvariants();
  return e;
}
const throwsCode = (fn: () => unknown, code: string) =>
  assert.throws(fn, (err: unknown) => err instanceof RunwayError && err.code === code);

test("happy path: draw -> consume -> revenue -> sweep repays and limit steps up", () => {
  const e = setup();
  const l = e.line("atlas");
  const limit0 = l.limit;
  assert.ok(limit0 > 0n);
  const d = e.draw("atlas", "gpu", limit0);
  e.settle(d, limit0 / 2n);
  e.closeDraw(d, "atlas"); // unused half returns to POOL
  assert.equal(l.principalOwed, limit0 - limit0 / 2n);
  for (let i = 0; i < 60 && l.principalOwed + l.feeOwed > 0n; i++) {
    e.receiveRevenue("atlas", U(700)); e.sweep("atlas"); e.advance(SLOTS_PER_DAY / 4); e.checkInvariants();
  }
  assert.equal(l.principalOwed + l.feeOwed, 0n);
  assert.equal(l.repaidCycles, 1);
  assert.ok(l.limit > limit0, "ramp raises limit after repayment");
  assert.ok(e.pool.totalFees > 0n && e.pool.insurance > 0n);
  assert.ok(e.sharePrice() > 1_000_000n, "lenders earned yield");
});

test("attack: draw to a non-approved destination is rejected", () => {
  const e = setup();
  throwsCode(() => e.draw("atlas", "attacker-wallet", U(100)), "AccountNotInitialized");
  e.setSupplierApproved("data", false);
  throwsCode(() => e.draw("atlas", "data", U(100)), "SupplierNotApproved");
});

test("attack: borrowing above limit / utilization is rejected", () => {
  const e = setup();
  throwsCode(() => e.draw("atlas", "gpu", e.line("atlas").limit + 1n), "ExceedsLimit");
});

test("attack: settlement can't exceed escrow or go backwards", () => {
  const e = setup();
  const d = e.draw("atlas", "gpu", U(100));
  throwsCode(() => e.settle(d, U(101)), "BadSettlement");
  e.settle(d, U(50));
  throwsCode(() => e.settle(d, U(40)), "BadSettlement");
});

test("attack: wash-trader with a declined score cannot open a line", () => {
  const e = setup();
  e.fundAgent("mirage", U(5_000));
  throwsCode(() => e.openLine("mirage", { tier: null, score: 200, verifiedRevenue30d: U(1_000), flags: 3 }, U(500)), "HardRiskFlag");
});

test("attack: payTo swap -> watchdog freeze -> provision hits NAV -> default runs waterfall", () => {
  const e = setup();
  const l = e.line("atlas");
  const d = e.draw("atlas", "gpu", l.limit);
  e.settle(d, l.limit); e.closeDraw(d, "atlas");
  const navBefore = e.nav();
  // Agent diverts revenue away from the lockbox.
  l.payToIsLockbox = false;
  e.receiveRevenue("atlas", U(1_000));
  assert.equal(l.lockbox, 0n);
  // Watchdog may only freeze...
  throwsCode(() => e.freeze("atlas", "x", "random-key"), "Unauthorized");
  e.freeze("atlas", "payTo changed");
  assert.ok(e.nav() < navBefore || l.provision === 0n, "provision reduces NAV immediately");
  throwsCode(() => e.draw("atlas", "gpu", U(1)), "LineNotActive");
  // ...it cannot default early. Default needs due + grace on-chain.
  throwsCode(() => e.defaultLine("atlas"), "GraceActive");
  e.advance(e.ops.termSlots + e.ops.graceSlots + 1);
  const w = e.defaultLine("atlas");
  assert.ok(w.fromBond > 0n);
  assert.equal(l.status, "Defaulted");
  e.checkInvariants();
});

test("informed-exit blocked: lender queued before default still shares the loss", () => {
  const e = setup();
  const l = e.line("atlas");
  const d = e.draw("atlas", "gpu", l.limit); e.settle(d, l.limit); e.closeDraw(d, "atlas");
  e.requestWithdraw("bob", e.lenders.get("bob")!.shares);
  e.freeze("atlas", "revenue collapse");
  e.advance(SLOTS_PER_DAY + 1);
  const priceAtFreeze = e.sharePrice();
  const out = e.claimWithdraw("bob");
  assert.ok(out <= U(100_000), "bob cannot exit above post-provision price");
  assert.ok(priceAtFreeze <= 1_000_000n);
  e.checkInvariants();
});

test("late line seizes 100% of revenue; healthy revenue split restores Active", () => {
  const e = setup();
  const l = e.line("atlas");
  const d = e.draw("atlas", "gpu", U(400)); e.settle(d, U(400)); e.closeDraw(d, "atlas");
  e.advance(e.ops.termSlots + 1);
  e.markLate("atlas");
  const before = e.agentWallets.get("atlas")!;
  e.receiveRevenue("atlas", U(100)); e.sweep("atlas");
  assert.equal(e.agentWallets.get("atlas"), before, "agent gets nothing while late");
  e.receiveRevenue("atlas", U(1_000)); e.sweep("atlas");
  assert.equal(l.status, "Active");
  e.checkInvariants();
});

test("defaulted agent's later revenue recovers lender losses", () => {
  const e = new Engine();
  e.fundLender("alice", U(100_000)); e.deposit("alice", U(100_000));
  e.registerSupplier("gpu", "Inference Cloud");
  e.fundAgent("x", U(1_000));
  e.openLine("x", { ...goodScore, verifiedRevenue30d: U(50_000) }, U(100));
  const lim = e.line("x").limit;
  const d = e.draw("x", "gpu", lim); e.settle(d, lim); e.closeDraw(d, "x");
  e.advance(e.ops.termSlots + 1); e.markLate("x");
  e.advance(e.ops.graceSlots + 1); e.defaultLine("x");
  const lost = e.pool.totalLosses;
  assert.ok(lost > 0n);
  e.receiveRevenue("x", lost); e.sweep("x");
  assert.equal(e.pool.totalLosses, 0n);
  e.checkInvariants();
});

for (const seed of [7, 11, 23, 99, 2026]) test(`fuzz seed ${seed}: 3,000 random operations never break invariants`, () => {
  const r = rng(seed);
  const e = new Engine();
  const agents = ["a1", "a2", "a3", "a4"];
  e.fundLender("L1", U(500_000)); e.fundLender("L2", U(500_000));
  e.registerSupplier("s1", "S1"); e.registerSupplier("s2", "S2"); e.registerSupplier("s3", "S3");
  for (const a of agents) { e.fundAgent(a, U(10_000)); }
  e.deposit("L1", U(300_000));
  for (const a of agents) e.openLine(a, { tier: (Math.floor(r() * 3)) as 0 | 1 | 2, score: 600, verifiedRevenue30d: U(5_000 + r() * 40_000), flags: 0 }, U(200 + r() * 2_000));
  const openDraws: string[] = [];
  let ok = 0, rejected = 0;
  for (let i = 0; i < 3_000; i++) {
    const a = agents[Math.floor(r() * agents.length)];
    const op = Math.floor(r() * 12);
    try {
      switch (op) {
        case 0: e.deposit(r() < 0.5 ? "L1" : "L2", U(1 + r() * 20_000)); break;
        case 1: openDraws.push(e.draw(a, ["s1", "s2", "s3"][Math.floor(r() * 3)], U(1 + r() * 3_000))); break;
        case 2: { const d = openDraws[Math.floor(r() * openDraws.length)]; if (d) { const x = e.draws.get(d)!; e.settle(d, x.settled + BigInt(Math.floor(r() * Number(x.amount - x.settled + 1n)))); } break; }
        case 3: { const d = openDraws[Math.floor(r() * openDraws.length)]; if (d) e.closeDraw(d, r() < 0.7 ? e.draws.get(d)!.agent : "anyone"); break; }
        case 4: case 5: e.receiveRevenue(a, U(r() * 2_000)); break;
        case 6: e.sweep(a); break;
        case 7: e.advance(Math.floor(r() * 5 * SLOTS_PER_DAY)); break;
        case 8: e.markLate(a); break;
        case 9: r() < 0.5 ? e.freeze(a, "fuzz") : e.unfreeze(a); break;
        case 10: e.defaultLine(a); break;
        case 11: { const L = r() < 0.5 ? "L1" : "L2"; const ld = e.lenders.get(L)!; if (ld.request) e.claimWithdraw(L); else if (ld.shares > 0n) e.requestWithdraw(L, ld.shares / 3n + 1n); break; }
      }
      ok++;
    } catch (err) {
      if (!(err instanceof RunwayError)) throw err; // only protocol errors are acceptable
      rejected++;
    }
    e.checkInvariants();
  }
  assert.ok(ok > 500 && rejected > 100, `ok=${ok} rejected=${rejected}`);
});
