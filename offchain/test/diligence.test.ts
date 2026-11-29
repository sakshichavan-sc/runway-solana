import { test } from "node:test";
import assert from "node:assert/strict";
import { agentDiligence, supplierDiligence, applyDiligence, fixtureFetcher, firecrawlFetcher, defaultFetcher } from "../src/diligence.ts";
import { buildWorld, simSites } from "../src/simulate.ts";
import { score } from "../src/scorer.ts";

const w = buildWorld(42);
const fx = fixtureFetcher(simSites(w));
const agent = (id: string) => w.agents.find((a) => a.id === id)!;
const sc = (id: string) => score({ agent: agent(id).address, now: w.now, payments: w.payments, wallets: w.wallets, publicFunders: w.publicFunders });

test("honest agent passes every web check and gets a small bonus", async () => {
  const d = await agentDiligence({ siteUrl: agent("atlas").site, expectedPayTo: agent("atlas").linePda, fetcher: fx });
  assert.ok(d.checks.every((c) => c.ok), JSON.stringify(d.checks));
  assert.equal(d.scoreAdjustment, 40);
  assert.equal(d.pagesCrawled, 3);
});

test("scam site: red flags + a different payTo are caught", async () => {
  const d = await agentDiligence({ siteUrl: agent("mirage").site, expectedPayTo: agent("mirage").linePda, fetcher: fx });
  assert.ok(d.redFlags.includes("guaranteed return"));
  assert.equal(d.checks.find((c) => c.id === "PAYTO_PUBLISHED")!.ok, false);
  assert.ok(d.scoreAdjustment <= -180);
});

test("diligence adjusts the score but cannot rescue a hard decline", async () => {
  const atlas = applyDiligence(sc("atlas"), await agentDiligence({ siteUrl: agent("atlas").site, expectedPayTo: agent("atlas").linePda, fetcher: fx }));
  assert.equal(atlas.tier, 0);
  const nova = applyDiligence(sc("nova"), await agentDiligence({ siteUrl: agent("nova").site, expectedPayTo: agent("nova").linePda, fetcher: fx }));
  assert.equal(nova.tier, 2, `nova score ${nova.score}`);
  const fakeClean = { checks: [], scoreAdjustment: 900, redFlags: [], addressesSeen: [], subject: "", pagesCrawled: 1, via: "fixture" };
  assert.equal(applyDiligence(sc("mirage"), fakeClean).tier, null);
});

test("unreachable site is penalised, not crashed", async () => {
  const d = await agentDiligence({ siteUrl: "https://nowhere.example", fetcher: fx });
  assert.equal(d.checks[0].ok, false);
  assert.ok(d.scoreAdjustment < 0);
});

test("supplier checks", async () => {
  const d = await supplierDiligence({ siteUrl: "https://inference-cloud.example", fetcher: fx });
  assert.ok(d.checks.every((c) => c.ok));
});

test("firecrawl adapter parses v1 scrape responses", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => {
    assert.match(init.headers.authorization, /^Bearer fc-/);
    return new Response(JSON.stringify({ success: true, data: { markdown: "# Hi x402 api pricing usdc", links: ["https://a.example/pricing"], metadata: { title: "A", statusCode: 200 } } }), { status: 200 });
  }) as any;
  try {
    const p = await firecrawlFetcher("fc-test")("https://a.example");
    assert.equal(p.ok, true); assert.equal(p.via, "firecrawl"); assert.equal(p.links.length, 1);
  } finally { globalThis.fetch = orig; }
});

test("falls back to plain fetch when Firecrawl fails (free mode keeps working)", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: any) => {
    if (String(u).includes("firecrawl")) return new Response(JSON.stringify({ success: false, error: "quota" }), { status: 402 });
    return new Response("<html><title>T</title><body>x402 api pricing usdc agent endpoint</body></html>", { status: 200 });
  }) as any;
  try {
    const p = await defaultFetcher("fc-test")("https://b.example");
    assert.equal(p.via, "fetch"); assert.equal(p.ok, true);
  } finally { globalThis.fetch = orig; }
});
