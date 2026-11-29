/**
 * Voice for lenders: a short spoken briefing of the pool and instant spoken alerts
 * when a line is frozen or defaults.
 *
 * ElevenLabs text-to-speech when a key is configured (free tier: ~10k characters/month,
 * so briefings are kept short). Without a key, the dashboard falls back to the
 * browser's built-in speech synthesis — zero cost.
 */

export const DEFAULT_VOICE_ID = "21m00Tcm4TlvDq8ikWAM"; // ElevenLabs premade voice "Rachel"
export const DEFAULT_TTS_MODEL = "eleven_flash_v2_5";

export interface BriefingInput {
  navUsd: number;
  sharePrice: number;
  feesUsd: number;
  lossesUsd: number;
  insuranceUsd: number;
  utilizationPct: number;
  lines: { name: string; status: string; owedUsd: number; limitUsd: number }[];
}

const money = (x: number) => (x >= 1000 ? `${Math.round(x).toLocaleString("en-US")} dollars` : `${x.toFixed(2)} dollars`);

/** Plain-language briefing, kept under ~600 characters to fit free-tier budgets. */
export function buildBriefing(b: BriefingInput): string {
  const parts = [
    `Runway pool update. Pool value is ${money(b.navUsd)}, and each share is worth ${b.sharePrice.toFixed(4)} dollars.`,
    `Lenders have earned ${money(b.feesUsd)} in fees${b.lossesUsd > 0 ? ` and lost ${money(b.lossesUsd)}` : " with no losses"}.`,
    `${b.utilizationPct.toFixed(1)} percent of the pool is lent out.`,
  ];
  const trouble = b.lines.filter((l) => ["Frozen", "Late", "Defaulted"].includes(l.status));
  const healthy = b.lines.filter((l) => l.status === "Active");
  if (healthy.length) parts.push(`${healthy.map((l) => `${l.name} is in good standing${l.owedUsd > 0 ? `, owing ${money(l.owedUsd)}` : ""}`).join(". ")}.`);
  if (trouble.length) parts.push(`Attention: ${trouble.map((l) => `${l.name} is ${l.status.toLowerCase()}`).join(", ")}.`);
  return parts.join(" ").slice(0, 700);
}

export function buildAlert(kind: "freeze" | "default" | "late", name: string, detail = ""): string {
  if (kind === "freeze") return `Alert. ${name}'s credit line was frozen. ${detail}`.trim();
  if (kind === "late") return `Notice. ${name} is past due. All of its revenue now goes to lenders.`;
  return `Alert. ${name} defaulted. ${detail}`.trim();
}

/** Call ElevenLabs TTS. Works in Node 18+ and in browsers. Returns MP3 bytes. */
export async function elevenLabsTts(text: string, apiKey: string, voiceId = DEFAULT_VOICE_ID, fetchImpl: typeof fetch = fetch): Promise<ArrayBuffer> {
  const res = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_64`, {
    method: "POST",
    headers: { "xi-api-key": apiKey, "content-type": "application/json", accept: "audio/mpeg" },
    body: JSON.stringify({ text, model_id: DEFAULT_TTS_MODEL, voice_settings: { stability: 0.5, similarity_boost: 0.75 } }),
  });
  if (!res.ok) throw new Error(`ElevenLabs ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.arrayBuffer();
}
