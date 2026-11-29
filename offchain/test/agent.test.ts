import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, reviewWithLlm, llmFromEnv, type Market, type CreditState } from "../src/agent.ts";

const m: Market = { demandPerDay: 100_000, capacityPerDay: 70_000, pricePerCall: 0.01, computeCostPerCall: 0.004, horizonDays: 14 };
const c: CreditState = { status: "Active", limit: 5000, owed: 0, feeBps: 400, repayBps: 1500, daysToDue: 30, baseRevenuePerDay: 600 };

test("borrows when unserved demand is profitable and repayable", () => {
  const d = decide(m, c);
  assert.equal(d.action, "borrow");
  assert.equal(d.amount, Math.floor(30_000 * 0.004 * 14));
  assert.ok(d.metrics.roi > 0.2);
  assert.ok(d.metrics.paybackDays < 24);
});

test("never exceeds available credit", () => {
  const d = decide({ ...m, demandPerDay: 100_000 }, { ...c, limit: 300, owed: 100 });
  assert.ok(d.amount <= 200);
});

test("holds when margin is too thin", () => {
  const d = decide({ ...m, computeCostPerCall: 0.0095 }, c);
  assert.equal(d.action, "hold");
  assert.match(d.reasons.at(-1)!, /below the 20% minimum/);
});

test("holds when it could not repay before the due date", () => {
  const d = decide(m, { ...c, daysToDue: 2, owed: 2000, baseRevenuePerDay: 50 });
  assert.equal(d.action, "hold");
});

test("holds when the line is not active or there is no unserved demand", () => {
  assert.equal(decide(m, { ...c, status: "Frozen" }).action, "hold");
  assert.equal(decide({ ...m, demandPerDay: 60_000 }, c).action, "hold");
});

test("LLM can veto but never increase; failures fall back to template", async () => {
  const d = decide(m, c);
  const veto = (async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"agree": false, "note": "Too risky."}' } }] }))) as unknown as typeof fetch;
  const v = await reviewWithLlm("Atlas", d, { baseUrl: "x", apiKey: "k", model: "m" }, veto);
  assert.equal(v.action, "hold"); assert.equal(v.amount, 0); assert.ok(v.vetoedByLlm);
  const greedy = (async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"agree": true, "note": "Borrow 1000000 instead!", "amount": 1000000}' } }] }))) as unknown as typeof fetch;
  const g = await reviewWithLlm("Atlas", d, { baseUrl: "x", apiKey: "k", model: "m" }, greedy);
  assert.equal(g.amount, d.amount);
  const broken = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
  const b = await reviewWithLlm("Atlas", d, { baseUrl: "x", apiKey: "k", model: "m" }, broken);
  assert.equal(b.action, "borrow"); assert.match(b.explanation!, /Atlas is borrowing/);
  const none = await reviewWithLlm("Atlas", d, null);
  assert.match(none.explanation!, /Atlas is borrowing/);
  assert.equal(llmFromEnv({}), null);
});
