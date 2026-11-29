/**
 * Indexer: pulls USDC transfers into each agent's receiving accounts and builds the
 * funding graph for every payer, then writes to Supabase for the scorer & dashboard.
 *   AGENTS='["<agent pubkey>", ...]' npx tsx scripts/indexer.ts
 * For production, replace polling with Helius enhanced webhooks.
 */
import { createClient } from "@supabase/supabase-js";
import ws from "ws";
import { PublicKey } from "@solana/web3.js";
import * as C from "./common.ts";

const sb = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!, { realtime: { transport: ws as any } });
const agents: string[] = JSON.parse(process.env.AGENTS ?? "[]");
const USDC = C.USDC_MINT.toBase58();

async function firstFunder(addr: PublicKey) {
  let before: string | undefined; let oldest: any = null;
  for (let i = 0; i < 10; i++) {
    const page = await C.connection.getSignaturesForAddress(addr, { before, limit: 1000 });
    if (!page.length) break;
    oldest = page[page.length - 1]; before = oldest.signature;
    if (page.length < 1000) break;
  }
  if (!oldest) return null;
  const tx = await C.connection.getParsedTransaction(oldest.signature, { maxSupportedTransactionVersion: 0 });
  const ix: any = tx?.transaction.message.instructions.find((i: any) => i.parsed?.type === "transfer" || i.parsed?.type === "transferChecked");
  const funder = ix?.parsed?.info?.source ?? ix?.parsed?.info?.authority ?? null;
  return { funder, firstSeen: new Date((oldest.blockTime ?? 0) * 1000).toISOString() };
}

async function indexAgent(agentStr: string) {
  const agent = new PublicKey(agentStr);
  const receivers = [C.ata(agent), C.lockboxFor(C.linePda(agent))];
  for (const acct of receivers) {
    const sigs = await C.connection.getSignaturesForAddress(acct, { limit: 1000 });
    for (const s of sigs) {
      const tx = await C.connection.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
      if (!tx || tx.meta?.err) continue;
      const pre = tx.meta?.preTokenBalances ?? []; const post = tx.meta?.postTokenBalances ?? [];
      for (const p of post.filter((b) => b.mint === USDC && b.owner)) {
        const before = pre.find((b) => b.accountIndex === p.accountIndex);
        const delta = BigInt(p.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? "0");
        if (delta <= 0n || !receivers.some((r) => tx.transaction.message.accountKeys[p.accountIndex].pubkey.equals(r))) continue;
        const sender = pre.find((b) => b.mint === USDC && b.owner && BigInt(b.uiTokenAmount.amount) > BigInt(post.find((x) => x.accountIndex === b.accountIndex)?.uiTokenAmount.amount ?? "0"))?.owner;
        if (!sender) continue;
        await sb.from("payments").upsert({ signature: s.signature, ix_index: p.accountIndex, slot: s.slot, ts: new Date((s.blockTime ?? 0) * 1000).toISOString(), from_addr: sender, to_addr: agentStr, amount_raw: delta.toString() });
        const { data } = await sb.from("wallets").select("address").eq("address", sender).maybeSingle();
        if (!data) {
          const f = await firstFunder(new PublicKey(sender));
          if (f) await sb.from("wallets").upsert({ address: sender, funder: f.funder, first_seen: f.firstSeen });
        }
      }
    }
  }
  console.log(`indexed ${agentStr}`);
}

for (const a of agents) await indexAgent(a);
