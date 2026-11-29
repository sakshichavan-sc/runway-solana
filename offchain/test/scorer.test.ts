import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { buildWorld } from "../src/simulate.ts";
import { score, FLAGS } from "../src/scorer.ts";
import * as P from "../src/payload.ts";

const world = buildWorld(42);
const run = (id: string) => {
  const a = world.agents.find((x) => x.id === id)!;
  return score({ agent: a.address, now: world.now, payments: world.payments, wallets: world.wallets, publicFunders: world.publicFunders });
};

test("honest agent gets a top tier with clean flags", () => {
  const s = run("atlas");
  assert.ok(s.tier === 0 || s.tier === 1, `tier ${s.tier} score ${s.score}`);
  assert.equal(s.flags & FLAGS.WASH_TRADING, 0);
  assert.equal(s.flags & FLAGS.SHARED_FUNDER, 0);
  assert.ok(s.features.excludedShare < 0.05);
});

test("wash trader is declined even though gross revenue is highest", () => {
  const atlas = run("atlas");
  const s = run("mirage");
  assert.ok(s.grossRevenue30d > atlas.grossRevenue30d, "mirage must look bigger on gross");
  assert.equal(s.tier, null);
  assert.ok(s.flags & FLAGS.WASH_TRADING);
  assert.ok(s.flags & FLAGS.SHARED_FUNDER);
  assert.ok(s.reasons.some((r) => r.code === "SYBIL"));
  assert.ok(s.reasons.some((r) => r.code === "LOOP"));
  assert.ok(s.reasons.some((r) => r.code === "SELF"));
});

test("young lumpy agent gets haircuts and a lower tier", () => {
  const s = run("nova");
  const atlas = run("atlas");
  assert.ok(s.score < atlas.score);
  assert.ok(s.verifiedRevenue30d < s.eligibleRevenue30d, "haircut applied");
  assert.ok(s.flags & FLAGS.VOLATILE_REVENUE);
});

test("exchange-funded strangers are NOT treated as a sybil cluster", () => {
  const s = run("atlas");
  assert.equal(s.features.excluded.sharedFunder, 0n);
});

test("scoring is deterministic", () => {
  assert.deepEqual(run("atlas"), run("atlas"));
});

test("payload is 139 bytes, round-trips, and signature verifies", () => {
  const key = (n: number) => P.b58encode(randomBytes(32).map((b, i) => (i === 0 ? n : b)));
  const payload: P.ScorePayload = {
    programId: "C62VTP295gzkdPRXGDgt8g9K3p2Srh6E3SJXLHuUffyN",
    pool: key(7), agent: key(9), tier: 1,
    verifiedRevenue30d: 12_345_678_901n, nonce: 42n, expirySlot: 987_654_321n, riskFlags: FLAGS.YOUNG_PAYERS,
  };
  const bytes = P.encodeScorePayload(payload);
  assert.equal(bytes.length, 139);
  assert.deepEqual(P.decodeScorePayload(bytes), payload);
  const k = P.keyFromSeed(randomBytes(32));
  const sig = P.signPayload(k.priv, bytes);
  assert.ok(P.verifyPayload(k.pub, bytes, sig));
  const tampered = bytes.slice(); tampered[113] ^= 1;
  assert.ok(!P.verifyPayload(k.pub, tampered, sig), "tampered revenue must fail");
  const ix = P.ed25519InstructionData(k.pubBytes, sig, bytes);
  assert.equal(ix[0], 1);
  assert.equal(new DataView(ix.buffer).getUint16(4, true), 0xffff);
  assert.equal(ix.length, 16 + 32 + 64 + 139);
});
