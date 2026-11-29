import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePaymentRequired, payToOk, revenueCollapsed, probe, runWatchdog } from "../src/watchdog.ts";

const PDA = "LinePda1111111111111111111111111111111111111";
const v1 = (payTo: string) => JSON.stringify({ x402Version: 1, accepts: [{ scheme: "exact", network: "solana-devnet", payTo, asset: "USDC", maxAmountRequired: "10000" }] });
const fakeFetch = (status: number, body: string, headers: Record<string, string> = {}) =>
  (async () => new Response(body, { status, headers })) as unknown as typeof fetch;

test("parses x402 v1 body and v2 base64 header", () => {
  assert.equal(parsePaymentRequired(402, {}, v1(PDA))[0].payTo, PDA);
  const h = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: "exact", network: "solana:devnet", payTo: PDA, amount: "1" }] })).toString("base64");
  assert.equal(parsePaymentRequired(402, { "payment-required": h }, "")[0].payTo, PDA);
  assert.deepEqual(parsePaymentRequired(200, {}, v1(PDA)), []);
});

test("payTo must be the line PDA on every Solana option", () => {
  assert.ok(payToOk(parsePaymentRequired(402, {}, v1(PDA)), PDA));
  assert.ok(!payToOk(parsePaymentRequired(402, {}, v1("AttackerWallet")), PDA));
});

test("probe flags a diverted endpoint", async () => {
  const r = await probe({ agent: "atlas", linePda: PDA, endpoint: "http://x" }, fakeFetch(402, v1("Elsewhere")));
  assert.equal(r.alert, "PAYTO_CHANGED");
  const ok = await probe({ agent: "atlas", linePda: PDA, endpoint: "http://x" }, fakeFetch(402, v1(PDA)));
  assert.equal(ok.ok, true);
});

test("revenue collapse threshold", () => {
  assert.ok(revenueCollapsed({ last72h: 100, avgDaily30d: 500 }));
  assert.ok(!revenueCollapsed({ last72h: 1400, avgDaily30d: 500 }));
});

test("watchdog only calls freeze, and only on alerts", async () => {
  const frozen: [string, number][] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = fakeFetch(402, v1("Elsewhere"));
  try {
    await runWatchdog({
      once: true,
      borrowers: async () => [{ agent: "atlas", linePda: PDA, endpoint: "http://x" }],
      revenue: async () => ({ last72h: 1500, avgDaily30d: 500 }),
      freeze: async (a, r) => { frozen.push([a, r]); return "sig"; },
    });
  } finally { globalThis.fetch = orig; }
  assert.deepEqual(frozen, [["atlas", 1]]);
});
