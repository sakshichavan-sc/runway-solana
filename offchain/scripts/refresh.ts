/**
 * Re-scores an agent (revenue + live website due diligence) and updates its line on-chain
 * via refresh_score. Because the program recomputes the limit with repaid cycles, a borrower
 * that has repaid sees its limit step up. Also stores the signed score in Supabase.
 *   AGENT=atlas npx tsx scripts/refresh.ts
 */
import { Ed25519Program, SYSVAR_INSTRUCTIONS_PUBKEY } from "@solana/web3.js";
import { createClient } from "@supabase/supabase-js";
import ws from "ws";
import * as C from "./common.ts";
import { buildWorld, simSites } from "../src/simulate.ts";
import { score } from "../src/scorer.ts";
import { agentDiligence, applyDiligence, defaultFetcher, fixtureFetcher } from "../src/diligence.ts";
import { encodeScorePayload, signPayload, keyFromSeed } from "../src/payload.ts";

const name = process.env.AGENT ?? "atlas";
const agent = C.kp(name);
const line = C.linePda(agent.publicKey);
const before: any = await C.program.account.creditLine.fetch(line);
const usd = (x: any) => (Number(x.toString()) / 1e6).toLocaleString();

const w = buildWorld(42);
const profile = w.agents.find((a) => a.id === name) ?? w.agents[0];
const base = score({ agent: profile.address, now: w.now, payments: w.payments, wallets: w.wallets, publicFunders: w.publicFunders });
const live = process.env.AGENT_SITE;
const dd = await agentDiligence({
  siteUrl: live || profile.site,
  expectedPayTo: live ? line.toBase58() : profile.linePda,
  fetcher: live ? defaultFetcher() : fixtureFetcher(simSites(w)),
});
const s = applyDiligence(base, dd);
console.log(`Website check via ${dd.via} on ${dd.subject}: ${dd.pagesCrawled} pages, ${dd.scoreAdjustment >= 0 ? "+" : ""}${dd.scoreAdjustment} points`);
for (const c of dd.checks) console.log(`  ${c.ok ? "+" : "-"} ${c.detail}`);
console.log(`Score ${s.score} -> Tier ${s.tier === null ? "DECLINED" : "ABC"[s.tier]}`);
if (s.tier === null) { console.log("Declined: no signature issued."); process.exit(0); }

const slot = await C.connection.getSlot();
const nonce = BigInt(Date.now());
const msg = encodeScorePayload({
  programId: C.PROGRAM_ID.toBase58(), pool: C.poolPda.toBase58(), agent: agent.publicKey.toBase58(),
  tier: s.tier, verifiedRevenue30d: base.verifiedRevenue30d, nonce, expirySlot: BigInt(slot + 900), riskFlags: base.flags,
});
const key = keyFromSeed(C.kp("scorer").secretKey.slice(0, 32));
const signature = signPayload(key.priv, msg);
const edIx = Ed25519Program.createInstructionWithPublicKey({ publicKey: C.kp("scorer").publicKey.toBytes(), message: msg, signature });

const sig = await C.program.methods.refreshScore()
  .accountsPartial({ agent: agent.publicKey, line, instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY })
  .preInstructions([edIx])
  .signers([agent]).rpc();
const after: any = await C.program.account.creditLine.fetch(line);
console.log("refresh_score", C.explorer(sig));
console.log(`Tier ${"ABC"[before.tier]} -> ${"ABC"[after.tier]}, limit $${usd(before.limit)} -> $${usd(after.limit)} (repaid cycles: ${after.repaidCycles})`);

if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY) {
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { realtime: { transport: ws as any } });
  await sb.from("agents").upsert({ address: agent.publicKey.toBase58(), name, line_pda: line.toBase58(), endpoint: process.env.AGENT_ENDPOINT ?? null });
  const { error } = await sb.from("scores").insert({
    agent: agent.publicKey.toBase58(), nonce: nonce.toString(), score: s.score, tier: s.tier,
    gross_rev_raw: base.grossRevenue30d.toString(), verified_rev_raw: base.verifiedRevenue30d.toString(), risk_flags: base.flags,
    reasons: s.reasons, features: { diligence: dd, eligiblePayers: base.features.eligiblePayers, weeklyCv: base.features.weeklyCv },
    payload_hex: Buffer.from(msg).toString("hex"), signature_hex: Buffer.from(signature).toString("hex"), expiry_slot: slot + 900,
  });
  console.log(error ? `supabase: ${error.message}` : "Signed score stored in Supabase.");
}
