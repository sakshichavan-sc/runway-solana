/**
 * Production scorer job: reads indexed payments + funding graph from Supabase,
 * runs the deterministic scorer + web due diligence, signs the 139-byte payload
 * with the scorer key, and stores everything in `scores` (the dashboard reads it).
 *
 *   AGENT=atlas AGENT_SITE=https://your-agent-site npx tsx scripts/score-and-sign.ts
 * The agent then submits [ed25519 verify ix, open_line/refresh_score] using the stored signature.
 */
import { createClient } from "@supabase/supabase-js";
import ws from "ws";
import * as C from "./common.ts";
import { score, type Payment, type WalletInfo } from "../src/scorer.ts";
import { agentDiligence, applyDiligence, defaultFetcher } from "../src/diligence.ts";
import { encodeScorePayload, keyFromSeed, signPayload } from "../src/payload.ts";

const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { realtime: { transport: ws as any } });
const name = process.env.AGENT ?? "atlas";
const agent = C.kp(name).publicKey;
const line = C.linePda(agent);
const since = new Date(Date.now() - 31 * 86_400_000).toISOString();

const { data: rows, error } = await sb.from("payments").select("*").or(`to_addr.eq.${agent.toBase58()},from_addr.eq.${agent.toBase58()}`).gte("ts", since);
if (error) throw error;
const payments: Payment[] = (rows ?? []).map((r: any) => ({ sig: r.signature, ts: Math.floor(new Date(r.ts).getTime() / 1000), from: r.from_addr, to: r.to_addr, amount: BigInt(r.amount_raw) }));
const addrs = [...new Set(payments.flatMap((p) => [p.from, p.to]))];
const { data: ws } = await sb.from("wallets").select("*").in("address", addrs.length ? addrs : ["-"]);
const wallets = new Map<string, WalletInfo>((ws ?? []).map((w: any) => [w.address, { address: w.address, funder: w.funder, firstSeenTs: Math.floor(new Date(w.first_seen).getTime() / 1000) }]));
const publicFunders = new Set<string>((ws ?? []).filter((w: any) => w.is_public).map((w: any) => w.address));

const base = score({ agent: agent.toBase58(), now: Math.floor(Date.now() / 1000), payments, wallets, publicFunders });
const site = process.env.AGENT_SITE;
const dd = site ? await agentDiligence({ siteUrl: site, expectedPayTo: line.toBase58(), fetcher: defaultFetcher() }) : null;
const s = dd ? applyDiligence(base, dd) : base;
console.log(`score ${s.score} tier ${s.tier} flags ${base.flagNames.join(",") || "none"}${dd ? ` (diligence ${dd.scoreAdjustment} via ${dd.via})` : ""}`);

let payloadHex: string | null = null, sigHex: string | null = null, expiry: number | null = null;
const nonce = BigInt(Date.now());
if (s.tier !== null) {
  expiry = (await C.connection.getSlot()) + 900;
  const msg = encodeScorePayload({ programId: C.PROGRAM_ID.toBase58(), pool: C.poolPda.toBase58(), agent: agent.toBase58(), tier: s.tier, verifiedRevenue30d: base.verifiedRevenue30d, nonce, expirySlot: BigInt(expiry), riskFlags: base.flags });
  const key = keyFromSeed(C.kp("scorer").secretKey.slice(0, 32));
  payloadHex = Buffer.from(msg).toString("hex");
  sigHex = Buffer.from(signPayload(key.priv, msg)).toString("hex");
}

await sb.from("agents").upsert({ address: agent.toBase58(), name, line_pda: line.toBase58(), endpoint: process.env.AGENT_ENDPOINT ?? null });
const { error: e2 } = await sb.from("scores").insert({
  agent: agent.toBase58(), nonce: nonce.toString(), score: s.score, tier: s.tier,
  gross_rev_raw: base.grossRevenue30d.toString(), verified_rev_raw: base.verifiedRevenue30d.toString(), risk_flags: base.flags,
  reasons: s.reasons, features: { ...base.features, excluded: Object.fromEntries(Object.entries(base.features.excluded).map(([k, v]) => [k, v.toString()])), diligence: dd },
  payload_hex: payloadHex, signature_hex: sigHex, expiry_slot: expiry,
});
if (e2) throw e2;
console.log(s.tier === null ? "Declined: no signature issued." : `Signed score stored (nonce ${nonce}).`);
