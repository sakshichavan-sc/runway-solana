/**
 * Shared devnet wiring. Requires: `anchor build` (for target/idl/runway.json),
 * `npm i` in /offchain, and a .env (see .env.example).
 * NOTE: written without network access — run `npm run devnet:init` first and fix any IDL naming drift.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";

export const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
export const connection = new Connection(RPC, { commitment: "confirmed", wsEndpoint: process.env.WS_URL || "wss://api.devnet.solana.com/" });

export function loadKeypair(path: string): Keypair {
  const p = path.replace(/^~/, process.env.HOME ?? "");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
}

export const admin = loadKeypair(process.env.ADMIN_KEYPAIR ?? "~/.config/solana/id.json");
export const keysDir = resolve(process.env.KEYS_DIR ?? "./.keys");
export const kp = (name: string) => loadKeypair(`${keysDir}/${name}.json`);

const idl = JSON.parse(readFileSync(resolve("../target/idl/runway.json"), "utf8"));
export const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(admin), { commitment: "confirmed" });
anchor.setProvider(provider);
export const program = new anchor.Program(idl, provider) as anchor.Program<any>;
export const PROGRAM_ID: PublicKey = program.programId;

const seed = (s: string) => Buffer.from(s);
export const pda = (...seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];

export const configPda = pda(seed("config"));
export const poolPda = pda(seed("pool"), configPda.toBuffer());
export const vaultPda = pda(seed("vault"), poolPda.toBuffer());
export const insurancePda = pda(seed("insurance"), poolPda.toBuffer());
export const shareMintPda = pda(seed("shares"), poolPda.toBuffer());
export const linePda = (agent: PublicKey) => pda(seed("line"), poolPda.toBuffer(), agent.toBuffer());
export const bondPda = (line: PublicKey) => pda(seed("bond"), line.toBuffer());
export const reservePda = (line: PublicKey) => pda(seed("reserve"), line.toBuffer());
export const supplierPda = (authority: PublicKey) => pda(seed("supplier"), poolPda.toBuffer(), authority.toBuffer());
export const withdrawPda = (lender: PublicKey) => pda(seed("withdraw"), poolPda.toBuffer(), lender.toBuffer());
export const drawPda = (line: PublicKey, index: bigint) => {
  const b = Buffer.alloc(8); b.writeBigUInt64LE(index);
  return pda(seed("draw"), line.toBuffer(), b);
};
export const escrowPda = (draw: PublicKey) => pda(seed("escrow"), draw.toBuffer());

export const USDC_MINT = process.env.USDC_MINT?.trim() ? new PublicKey(process.env.USDC_MINT.trim()) : PublicKey.default;
export const TOKEN_PROGRAM = TOKEN_PROGRAM_ID;
/** The lockbox is the ATA of the credit-line PDA (off-curve owner). */
export const lockboxFor = (line: PublicKey) => getAssociatedTokenAddressSync(USDC_MINT, line, true);
export const ata = (owner: PublicKey) => getAssociatedTokenAddressSync(USDC_MINT, owner, true);

export const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
