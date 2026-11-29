/**
 * Buyer bots: hit a seller's x402 endpoint, pay the advertised payTo, retry with proof.
 *   SELLER=http://localhost:4021/research CALLS=50 npx tsx scripts/buyer-bots.ts
 */
import { getAssociatedTokenAddressSync, transfer } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import * as C from "./common.ts";

const seller = process.env.SELLER ?? "http://localhost:4021/research";
const calls = Number(process.env.CALLS ?? 20);
const buyer = C.kp("buyer");

for (let i = 0; i < calls; i++) {
  const r1 = await fetch(`${seller}?q=call-${i}`);
  if (r1.status !== 402) { console.log("unexpected", r1.status); continue; }
  const req = (await r1.json()).accepts[0];
  const to = getAssociatedTokenAddressSync(new PublicKey(req.asset), new PublicKey(req.payTo), true);
  const sig = await transfer(C.connection, buyer, C.ata(buyer.publicKey), to, buyer, BigInt(req.maxAmountRequired));
  const r2 = await fetch(`${seller}?q=call-${i}`, { headers: { "x-payment": Buffer.from(JSON.stringify({ signature: sig })).toString("base64") } });
  console.log(`call ${i}: paid ${Number(req.maxAmountRequired) / 1e6} USDC -> ${req.payTo.slice(0, 8)}… status ${r2.status}`);
}
