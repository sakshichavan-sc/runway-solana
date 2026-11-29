import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBriefing, buildAlert, elevenLabsTts } from "../src/voice.ts";

test("briefing is short and mentions trouble", () => {
  const t = buildBriefing({ navUsd: 350060, sharePrice: 1.0001, feesUsd: 85.66, lossesUsd: 16.43, insuranceUsd: 0, utilizationPct: 0.4,
    lines: [{ name: "Atlas", status: "Active", owedUsd: 0, limitUsd: 5249 }, { name: "Nova", status: "Defaulted", owedUsd: 0, limitUsd: 0 }] });
  assert.ok(t.length < 700);
  assert.match(t, /Nova is defaulted/);
  assert.match(t, /lost 16.43 dollars/);
  assert.match(buildAlert("freeze", "Nova", "Its payment address changed."), /frozen/);
});

test("ElevenLabs client sends key and returns audio", async () => {
  const f = (async (url: string, init: any) => {
    assert.match(url, /text-to-speech\/v1voice/);
    assert.equal(init.headers["xi-api-key"], "k");
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  }) as unknown as typeof fetch;
  const buf = await elevenLabsTts("hi", "k", "v1voice", f);
  assert.equal(buf.byteLength, 3);
  const bad = (async () => new Response("quota exceeded", { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(elevenLabsTts("hi", "k", "v", bad), /ElevenLabs 401/);
});
