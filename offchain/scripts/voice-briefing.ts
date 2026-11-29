/**
 * Generates a spoken pool briefing from live devnet state.
 *   ELEVENLABS_API_KEY=... npx tsx scripts/voice-briefing.ts   -> briefing.mp3
 * Without a key it prints the text (the dashboard can speak it with browser TTS).
 */
import { writeFileSync } from "node:fs";
import * as C from "./common.ts";
import { buildBriefing, elevenLabsTts } from "../src/voice.ts";

const n = (x: any) => Number(x.toString()) / 1e6;
const pool: any = await C.program.account.pool.fetch(C.poolPda);
const lines: { name: string; status: string; owedUsd: number; limitUsd: number }[] = [];
for (const name of ["atlas", "mirage", "nova"]) {
  try {
    const l: any = await C.program.account.creditLine.fetch(C.linePda(C.kp(name).publicKey));
    const st = Object.keys(l.status)[0];
    lines.push({ name, status: st.charAt(0).toUpperCase() + st.slice(1), owedUsd: n(l.principalOwed) + n(l.feeOwed), limitUsd: n(l.limit) });
  } catch { /* no line */ }
}
const nav = n(pool.idle) + n(pool.outstandingPrincipal) - n(pool.provisions);
const text = buildBriefing({
  navUsd: nav, sharePrice: 1, feesUsd: n(pool.totalFeesEarned), lossesUsd: n(pool.totalLosses), insuranceUsd: n(pool.insurance),
  utilizationPct: nav > 0 ? (n(pool.outstandingPrincipal) / (n(pool.idle) + n(pool.outstandingPrincipal))) * 100 : 0, lines,
});
console.log(text);
if (process.env.ELEVENLABS_API_KEY) {
  const mp3 = await elevenLabsTts(text, process.env.ELEVENLABS_API_KEY, process.env.ELEVENLABS_VOICE_ID);
  writeFileSync("briefing.mp3", Buffer.from(mp3));
  console.log("Saved briefing.mp3");
}
