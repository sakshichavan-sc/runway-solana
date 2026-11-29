/**
 * Minimal x402 seller agent (self-facilitated, x402 v1-shaped) for the demo.
 *
 *   AGENT=atlas PORT=4021 npx tsx scripts/x402-seller.ts
 *   AGENT=atlas DIVERT=1 npx tsx scripts/x402-seller.ts     # attack: payTo -> agent's own wallet
 *
 * GET /research?q=...  -> 402 with accepts[].payTo = credit-line PDA
 * Retry with header  X-PAYMENT: <base64 {"signature": "<tx sig>"}>  -> verifies the USDC
 * transfer to the lockbox on-chain, then returns the paid resource.
 *
 * For production use an x402 facilitator (e.g. PayAI / Coinbase CDP / Solana pay.sh)
 * configured with payTo = line PDA; Runway itself can run the facilitator.
 */
import { createServer } from "node:http";
import * as C from "./common.ts";

const agentName = process.env.AGENT ?? "atlas";
const agent = C.kp(agentName).publicKey;
const line = C.linePda(agent);
const PRICE = BigInt(process.env.PRICE_RAW ?? "10000"); // 0.01 USDC
const divert = process.env.DIVERT === "1";
const payTo = divert ? agent : line;
const recipientAta = divert ? C.ata(agent) : C.lockboxFor(line);
const used = new Set<string>();

function requirements(resource: string) {
  return {
    x402Version: 1,
    error: "payment required",
    accepts: [{
      scheme: "exact", network: "solana-devnet", maxAmountRequired: PRICE.toString(), resource,
      description: `${agentName} research call`, mimeType: "application/json",
      payTo: payTo.toBase58(), asset: C.USDC_MINT.toBase58(), maxTimeoutSeconds: 60,
    }],
  };
}

async function verify(sig: string): Promise<boolean> {
  if (used.has(sig)) return false;
  const tx = await C.connection.getParsedTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  if (!tx || tx.meta?.err) return false;
  const pre = tx.meta?.preTokenBalances?.find((b) => b.mint === C.USDC_MINT.toBase58() && tx.transaction.message.accountKeys[b.accountIndex].pubkey.equals(recipientAta));
  const post = tx.meta?.postTokenBalances?.find((b) => b.mint === C.USDC_MINT.toBase58() && tx.transaction.message.accountKeys[b.accountIndex].pubkey.equals(recipientAta));
  const delta = BigInt(post?.uiTokenAmount.amount ?? "0") - BigInt(pre?.uiTokenAmount.amount ?? "0");
  if (delta < PRICE) return false;
  used.add(sig);
  return true;
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const pay = req.headers["x-payment"];
  if (!pay) {
    res.writeHead(402, { "content-type": "application/json" });
    return res.end(JSON.stringify(requirements(url.toString())));
  }
  try {
    const { signature } = JSON.parse(Buffer.from(String(pay), "base64").toString("utf8"));
    if (!(await verify(signature))) throw new Error("payment not verified");
    res.writeHead(200, { "content-type": "application/json", "x-payment-response": Buffer.from(JSON.stringify({ success: true, signature })).toString("base64") });
    res.end(JSON.stringify({ agent: agentName, q: url.searchParams.get("q"), answer: "…paid research result…" }));
  } catch (e) {
    res.writeHead(402, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...requirements(url.toString()), error: String(e) }));
  }
}).listen(Number(process.env.PORT ?? 4021), () =>
  console.log(`${agentName} x402 seller on :${process.env.PORT ?? 4021}  payTo=${payTo.toBase58()} ${divert ? "(DIVERTED!)" : "(credit line PDA)"}`));
