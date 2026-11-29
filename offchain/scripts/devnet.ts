/**
 * Devnet orchestration for the Runway demo.
 *
 *   npx tsx scripts/devnet.ts setup        # keys, test-USDC mint, fund wallets  (needs devnet SOL in admin)
 *   npx tsx scripts/devnet.ts init         # initialize config + pool, register suppliers
 *   npx tsx scripts/devnet.ts deposit 200000
 *   npx tsx scripts/devnet.ts open atlas 2000     # score+sign off-chain, open line with bond
 *   npx tsx scripts/devnet.ts draw atlas 1500
 *   npx tsx scripts/devnet.ts settle atlas 0 1500
 *   npx tsx scripts/devnet.ts revenue atlas 300   # simulate an x402 buyer paying the lockbox
 *   npx tsx scripts/devnet.ts sweep atlas
 *   npx tsx scripts/devnet.ts attack-unapproved atlas   # expect: AccountNotInitialized / SupplierNotApproved
 *   npx tsx scripts/devnet.ts freeze atlas 1
 *   npx tsx scripts/devnet.ts late atlas ; npx tsx scripts/devnet.ts default atlas
 *   npx tsx scripts/devnet.ts state
 *
 * Demo params use short durations (minutes) so the full lifecycle fits in a live demo.
 */
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import * as anchor from "@coral-xyz/anchor";
import { Ed25519Program, Keypair, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, Transaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, transfer as splTransfer } from "@solana/spl-token";
import * as C from "./common.ts";
import { encodeScorePayload, signPayload, keyFromSeed } from "../src/payload.ts";
import { buildWorld, simSites } from "../src/simulate.ts";
import { score } from "../src/scorer.ts";
import { agentDiligence, applyDiligence, defaultFetcher, fixtureFetcher } from "../src/diligence.ts";

import BN from "bn.js";
const U = (n: number) => new BN(Math.round(n * 1e6));
const SLOT_SEC = 0.4; // conservative; Solana targets 200-400ms

export const DEMO_PARAMS = {
  revenueAdvanceBps: new BN(5000), bondMultiple: new BN(5),
  tierCaps: [U(50_000), U(20_000), U(5_000)], maxLinePoolBps: new BN(500), maxSupplierBps: new BN(2000),
  maxUtilizationBps: new BN(8000), tierFeeBps: [new BN(400), new BN(700), new BN(1200)],
  feeKinkBps: new BN(7000), feeMaxSurchargeBps: new BN(600), insuranceCutBps: new BN(1000),
  repayBps: new BN(1500), holdbackBps: new BN(500), reserveTargetBps: new BN(1000), minBond: U(100),
  termSlots: new BN(Math.round(600 / SLOT_SEC)),   // 10 min
  graceSlots: new BN(Math.round(300 / SLOT_SEC)),  // 5 min
  cooldownSlots: new BN(Math.round(60 / SLOT_SEC)), // 1 min
  drawTtlSlots: new BN(Math.round(600 / SLOT_SEC)),
};

const NAMES = ["scorer", "watchdog", "guardian", "lender", "atlas", "mirage", "nova", "supplier-gpu", "supplier-data", "buyer"];

async function setup() {
  if (!existsSync(C.keysDir)) mkdirSync(C.keysDir, { recursive: true });
  for (const n of NAMES) {
    const f = `${C.keysDir}/${n}.json`;
    if (!existsSync(f)) writeFileSync(f, JSON.stringify([...Keypair.generate().secretKey]));
  }
  // Fund SOL from admin (devnet faucets are rate limited; top admin up at faucet.solana.com)
  const tx = new Transaction();
  for (const n of NAMES) tx.add(SystemProgram.transfer({ fromPubkey: C.admin.publicKey, toPubkey: C.kp(n).publicKey, lamports: 0.05e9 }));
  await C.provider.sendAndConfirm(tx);
  const mint = await createMint(C.connection, C.admin, C.admin.publicKey, null, 6);
  console.log(`Test USDC mint: ${mint.toBase58()}  -> put USDC_MINT=${mint.toBase58()} in .env`);
  for (const [n, amt] of [["lender", 200_000], ["atlas", 5_000], ["mirage", 5_000], ["nova", 5_000], ["buyer", 100_000]] as const) {
    const a = await getOrCreateAssociatedTokenAccount(C.connection, C.admin, mint, C.kp(n).publicKey);
    await mintTo(C.connection, C.admin, mint, a.address, C.admin, amt * 1e6);
  }
  for (const n of ["supplier-gpu", "supplier-data"]) await getOrCreateAssociatedTokenAccount(C.connection, C.admin, mint, C.kp(n).publicKey);
  console.log("Wallets funded.");
}

async function init() {
  const sig = await C.program.methods
    .initialize({ guardian: C.kp("guardian").publicKey, scorer: C.kp("scorer").publicKey, watchdog: C.kp("watchdog").publicKey, params: DEMO_PARAMS, timelockSlots: new BN(150) })
    .accountsPartial({ payer: C.admin.publicKey, admin: C.admin.publicKey, usdcMint: C.USDC_MINT, tokenProgram: C.TOKEN_PROGRAM })
    .rpc();
  console.log("initialize", C.explorer(sig));
  for (const [n, label] of [["supplier-gpu", "Inference Cloud"], ["supplier-data", "Data Feeds Co"]]) {
    const auth = C.kp(n).publicKey;
    const s = await C.program.methods.registerSupplier(label)
      .accountsPartial({ payer: C.admin.publicKey, admin: C.admin.publicKey, supplierAuthority: auth, supplierPayout: C.ata(auth) })
      .rpc();
    console.log("register_supplier", label, C.explorer(s));
  }
}

async function deposit(amount: number) {
  const lender = C.kp("lender");
  const sig = await C.program.methods.deposit(U(amount))
    .accountsPartial({ lender: lender.publicKey, usdcMint: C.USDC_MINT, lenderUsdc: C.ata(lender.publicKey), tokenProgram: C.TOKEN_PROGRAM })
    .signers([lender]).rpc();
  console.log("deposit", C.explorer(sig));
}

/** Score with the deterministic scorer, sign the 139-byte payload, open the line in ONE tx. */
async function open(agentName: string, bond: number) {
  const agent = C.kp(agentName);
  // In production the scorer reads indexed payments from Supabase; for the demo we use the simulator profile.
  const w = buildWorld(42);
  const profile = w.agents.find((a) => a.id === agentName) ?? w.agents[0];
  const base = score({ agent: profile.address, now: w.now, payments: w.payments, wallets: w.wallets, publicFunders: w.publicFunders });
  // Due diligence: crawl the agent's public site (Firecrawl if FIRECRAWL_API_KEY is set, else plain fetch).
  // AGENT_SITE=https://your-agent-site  -> live crawl; unset -> simulated site fixtures.
  const line0 = C.linePda(agent.publicKey);
  const live = process.env.AGENT_SITE;
  const dd = await agentDiligence({
    siteUrl: live || profile.site,
    expectedPayTo: live ? line0.toBase58() : profile.linePda,
    fetcher: live ? defaultFetcher() : fixtureFetcher(simSites(w)),
  });
  console.log(`due diligence via ${dd.via}: ${dd.pagesCrawled} pages, adjustment ${dd.scoreAdjustment}`);
  const s = { ...applyDiligence(base, dd), verifiedRevenue30d: base.verifiedRevenue30d, flags: base.flags, flagNames: base.flagNames };
  console.log(`score ${s.score} tier ${s.tier} flags ${s.flagNames.join(",") || "none"}`);
  for (const r of s.reasons) console.log(`  ${r.impact === "positive" ? "+" : r.impact === "negative" ? "-" : "·"} ${r.detail}`);
  if (s.tier === null) { console.log("DECLINED — scorer will not sign. (This is the demo's wash-trader moment.)"); return; }

  const slot = await C.connection.getSlot();
  const scorer = C.kp("scorer");
  const msg = encodeScorePayload({
    programId: C.PROGRAM_ID.toBase58(), pool: C.poolPda.toBase58(), agent: agent.publicKey.toBase58(),
    tier: s.tier, verifiedRevenue30d: s.verifiedRevenue30d, nonce: BigInt(Date.now()), expirySlot: BigInt(slot + 900), riskFlags: s.flags,
  });
  const key = keyFromSeed(scorer.secretKey.slice(0, 32));
  const signature = signPayload(key.priv, msg);
  const edIx = Ed25519Program.createInstructionWithPublicKey({ publicKey: scorer.publicKey.toBytes(), message: msg, signature });

  const line = C.linePda(agent.publicKey);
  const sig = await C.program.methods.openLine(U(bond))
    .accountsPartial({
      agent: agent.publicKey, usdcMint: C.USDC_MINT, line, lockbox: C.lockboxFor(line),
      bondVault: C.bondPda(line), reserveVault: C.reservePda(line), agentUsdc: C.ata(agent.publicKey),
      instructionsSysvar: SYSVAR_INSTRUCTIONS_PUBKEY, tokenProgram: C.TOKEN_PROGRAM,
    })
    .preInstructions([edIx])
    .signers([agent]).rpc();
  console.log("open_line", C.explorer(sig));
  console.log(`>>> Set the agent's x402 payTo to the line PDA: ${line.toBase58()}`);
}

async function draw(agentName: string, amount: number, supplierName = "supplier-gpu") {
  const agent = C.kp(agentName);
  const line = C.linePda(agent.publicKey);
  const l: any = await C.program.account.creditLine.fetch(line);
  const d = C.drawPda(line, BigInt(l.drawCount.toString()));
  const sig = await C.program.methods.draw(U(amount))
    .accountsPartial({
      agent: agent.publicKey, usdcMint: C.USDC_MINT, line, supplier: C.supplierPda(C.kp(supplierName).publicKey),
      draw: d, escrow: C.escrowPda(d), tokenProgram: C.TOKEN_PROGRAM,
    })
    .signers([agent]).rpc();
  console.log(`draw #${l.drawCount} -> ${supplierName}`, C.explorer(sig));
}

async function settle(agentName: string, index: number, cumulative: number, supplierName = "supplier-gpu") {
  const agent = C.kp(agentName); const sup = C.kp(supplierName);
  const line = C.linePda(agent.publicKey); const d = C.drawPda(line, BigInt(index));
  const sig = await C.program.methods.settleDraw(U(cumulative))
    .accountsPartial({
      agent: agent.publicKey, supplierAuthority: sup.publicKey, usdcMint: C.USDC_MINT, line,
      supplier: C.supplierPda(sup.publicKey), supplierPayout: C.ata(sup.publicKey), draw: d, escrow: C.escrowPda(d), tokenProgram: C.TOKEN_PROGRAM,
    })
    .signers([agent, sup]).rpc();
  console.log("settle_draw", C.explorer(sig));
}

async function closeDraw(agentName: string, index: number) {
  const agent = C.kp(agentName);
  const line = C.linePda(agent.publicKey); const d = C.drawPda(line, BigInt(index));
  const dr: any = await C.program.account.draw.fetch(d);
  const sig = await C.program.methods.closeDraw()
    .accountsPartial({ caller: agent.publicKey, usdcMint: C.USDC_MINT, line, supplier: dr.supplier, draw: d, escrow: C.escrowPda(d), agentUsdc: C.ata(agent.publicKey), tokenProgram: C.TOKEN_PROGRAM })
    .signers([agent]).rpc();
  console.log("close_draw", C.explorer(sig));
}

/** Simulates an x402 buyer paying the agent (payTo = line PDA -> lands in lockbox ATA). */
async function revenue(agentName: string, amount: number) {
  const buyer = C.kp("buyer");
  const line = C.linePda(C.kp(agentName).publicKey);
  const sig = await splTransfer(C.connection, buyer, C.ata(buyer.publicKey), C.lockboxFor(line), buyer, amount * 1e6);
  console.log(`x402 payment ${amount} USDC -> lockbox`, C.explorer(sig));
}

async function sweep(agentName: string) {
  const agent = C.kp(agentName).publicKey; const line = C.linePda(agent);
  const sig = await C.program.methods.sweep()
    .accountsPartial({ caller: C.admin.publicKey, usdcMint: C.USDC_MINT, line, lockbox: C.lockboxFor(line), reserveVault: C.reservePda(line), agentUsdc: C.ata(agent), tokenProgram: C.TOKEN_PROGRAM })
    .rpc();
  console.log("sweep", C.explorer(sig));
}

async function attackUnapproved(agentName: string) {
  const agent = C.kp(agentName); const line = C.linePda(agent.publicKey);
  const l: any = await C.program.account.creditLine.fetch(line);
  const d = C.drawPda(line, BigInt(l.drawCount.toString()));
  const fake = Keypair.generate().publicKey; // attacker-controlled "supplier"
  try {
    await C.program.methods.draw(U(100))
      .accountsPartial({ agent: agent.publicKey, usdcMint: C.USDC_MINT, line, supplier: C.supplierPda(fake), draw: d, escrow: C.escrowPda(d), tokenProgram: C.TOKEN_PROGRAM })
      .signers([agent]).rpc();
    console.log("!!! UNEXPECTED: draw to unapproved destination succeeded");
  } catch (e: any) {
    console.log("REJECTED as expected:", e.error?.errorCode?.code ?? e.message);
  }
}

async function freeze(agentName: string, reason: number) {
  const w = C.kp("watchdog"); const line = C.linePda(C.kp(agentName).publicKey);
  const sig = await C.program.methods.freeze(reason).accountsPartial({ authority: w.publicKey, line }).signers([w]).rpc();
  console.log("freeze", C.explorer(sig));
}

async function late(agentName: string) {
  const sig = await C.program.methods.markLate().accountsPartial({ caller: C.admin.publicKey, line: C.linePda(C.kp(agentName).publicKey) }).rpc();
  console.log("mark_late", C.explorer(sig));
}

async function defaultLine(agentName: string) {
  const line = C.linePda(C.kp(agentName).publicKey);
  const sig = await C.program.methods.defaultLine()
    .accountsPartial({ caller: C.admin.publicKey, usdcMint: C.USDC_MINT, line, lockbox: C.lockboxFor(line), bondVault: C.bondPda(line), reserveVault: C.reservePda(line), tokenProgram: C.TOKEN_PROGRAM })
    .rpc();
  console.log("default_line", C.explorer(sig));
}

async function state() {
  const pool: any = await C.program.account.pool.fetch(C.poolPda);
  const f = (x: any) => (Number(x.toString()) / 1e6).toLocaleString();
  console.log({ idle: f(pool.idle), outstanding: f(pool.outstandingPrincipal), provisions: f(pool.provisions), insurance: f(pool.insurance), fees: f(pool.totalFeesEarned), losses: f(pool.totalLosses) });
  for (const n of ["atlas", "mirage", "nova"]) {
    try {
      const l: any = await C.program.account.creditLine.fetch(C.linePda(C.kp(n).publicKey));
      console.log(n, Object.keys(l.status)[0], { limit: f(l.limit), principal: f(l.principalOwed), fee: f(l.feeOwed), bond: f(l.bond), reserve: f(l.reserve), cycles: l.repaidCycles });
    } catch { /* no line */ }
  }
}

export { setup, init, deposit, open, draw, settle, closeDraw, revenue, sweep, attackUnapproved, freeze, late, defaultLine, state };

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const [cmd, a, b, c, d4] = isMain ? process.argv.slice(2) : [];
async function pda(agentName: string) {
  const agent = C.kp(agentName).publicKey;
  const line = C.linePda(agent);
  console.log(`agent:     ${agent.toBase58()}`);
  console.log(`line PDA:  ${line.toBase58()}   <- publish this as payTo on the agent's website`);
  console.log(`lockbox:   ${C.lockboxFor(line).toBase58()}`);
  console.log(`pool:      ${C.poolPda.toBase58()}   <- paste into the dashboard's Devnet tab`);
}

const cmds: Record<string, () => Promise<void>> = {
  setup, init, state, pda: () => pda(a ?? "atlas"),
  deposit: () => deposit(Number(a)),
  open: () => open(a, Number(b ?? 500)),
  draw: () => draw(a, Number(b), c),
  settle: () => settle(a, Number(b), Number(c), d4),
  "close-draw": () => closeDraw(a, Number(b)),
  revenue: () => revenue(a, Number(b)),
  sweep: () => sweep(a),
  "attack-unapproved": () => attackUnapproved(a),
  freeze: () => freeze(a, Number(b ?? 1)),
  late: () => late(a),
  default: () => defaultLine(a),
};
if (isMain) {
  if (!cmds[cmd]) { console.log(`commands: ${Object.keys(cmds).join(", ")}`); process.exit(1); }
  cmds[cmd]().catch((e) => { console.error(e); process.exit(1); });
}
