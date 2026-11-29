/**
 * Score payload encoding (must match programs/runway/src/state.rs::ScorePayload, 139 bytes)
 * and signing helpers. Zero dependencies: base58 and Ed25519 (node:crypto) built in.
 *
 * On-chain flow: tx = [ Ed25519Program verify ix (signature over these 139 bytes),
 *                       runway.open_line / refresh_score ]
 * With @solana/web3.js:  Ed25519Program.createInstructionWithPublicKey({ publicKey, message, signature })
 */
import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, KeyObject } from "node:crypto";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function b58decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error(`invalid base58 char ${c}`);
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const c of s) { if (c === "1") bytes.unshift(0); else break; }
  return Uint8Array.from(bytes);
}

export function b58encode(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x === 0) s = "1" + s; else break; }
  return s;
}

const pk32 = (s: string) => {
  const b = b58decode(s);
  if (b.length !== 32) throw new Error(`pubkey must be 32 bytes, got ${b.length}`);
  return b;
};

export interface ScorePayload {
  programId: string;
  pool: string;
  agent: string;
  tier: 0 | 1 | 2;
  verifiedRevenue30d: bigint;
  nonce: bigint;
  expirySlot: bigint;
  riskFlags: number;
}

export const SCORE_DOMAIN = new TextEncoder().encode("RUNWAY_SCORE_V1\0");
export const SCORE_LEN = 139;

export function encodeScorePayload(p: ScorePayload): Uint8Array {
  const out = new Uint8Array(SCORE_LEN);
  const dv = new DataView(out.buffer);
  out.set(SCORE_DOMAIN, 0);
  out.set(pk32(p.programId), 16);
  out.set(pk32(p.pool), 48);
  out.set(pk32(p.agent), 80);
  out[112] = p.tier;
  dv.setBigUint64(113, p.verifiedRevenue30d, true);
  dv.setBigUint64(121, p.nonce, true);
  dv.setBigUint64(129, p.expirySlot, true);
  dv.setUint16(137, p.riskFlags, true);
  return out;
}

export function decodeScorePayload(b: Uint8Array): ScorePayload {
  if (b.length !== SCORE_LEN) throw new Error("bad length");
  for (let i = 0; i < 16; i++) if (b[i] !== SCORE_DOMAIN[i]) throw new Error("bad domain");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return {
    programId: b58encode(b.slice(16, 48)),
    pool: b58encode(b.slice(48, 80)),
    agent: b58encode(b.slice(80, 112)),
    tier: b[112] as 0 | 1 | 2,
    verifiedRevenue30d: dv.getBigUint64(113, true),
    nonce: dv.getBigUint64(121, true),
    expirySlot: dv.getBigUint64(129, true),
    riskFlags: dv.getUint16(137, true),
  };
}

/** Build a Node KeyObject from a 32-byte Ed25519 seed (first half of a Solana secret key). */
export function keyFromSeed(seed32: Uint8Array): { priv: KeyObject; pub: KeyObject; pubBytes: Uint8Array } {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed32)]);
  const priv = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const pub = createPublicKey(priv);
  const spki = pub.export({ format: "der", type: "spki" }) as Buffer;
  return { priv, pub, pubBytes: Uint8Array.from(spki.subarray(spki.length - 32)) };
}

export function signPayload(priv: KeyObject, msg: Uint8Array): Uint8Array {
  return Uint8Array.from(edSign(null, Buffer.from(msg), priv));
}

export function verifyPayload(pub: KeyObject, msg: Uint8Array, sig: Uint8Array): boolean {
  return edVerify(null, Buffer.from(msg), pub, Buffer.from(sig));
}

/**
 * Raw Ed25519 precompile instruction data (single signature, all offsets in-ix,
 * instruction_index = 0xFFFF) — exactly what utils.rs::verify_score requires.
 */
export function ed25519InstructionData(pubkey: Uint8Array, sig: Uint8Array, msg: Uint8Array): Uint8Array {
  const HEADER = 16;
  const pkOff = HEADER, sigOff = pkOff + 32, msgOff = sigOff + 64;
  const data = new Uint8Array(msgOff + msg.length);
  const dv = new DataView(data.buffer);
  data[0] = 1; data[1] = 0;
  dv.setUint16(2, sigOff, true); dv.setUint16(4, 0xffff, true);
  dv.setUint16(6, pkOff, true); dv.setUint16(8, 0xffff, true);
  dv.setUint16(10, msgOff, true); dv.setUint16(12, msg.length, true); dv.setUint16(14, 0xffff, true);
  data.set(pubkey, pkOff); data.set(sig, sigOff); data.set(msg, msgOff);
  return data;
}
