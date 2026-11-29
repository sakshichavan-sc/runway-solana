/**
 * TypeScript port of crates/runway-math. Uses BigInt; must match Rust bit-for-bit.
 * Cross-checked against Rust-generated vectors in test/math.test.ts.
 */
export const BPS = 10_000n;
export const VIRTUAL_SHARES = 1_000_000n;
export const VIRTUAL_ASSETS = 1_000_000n;

export type Tier = 0 | 1 | 2;
export const TIER_NAMES = ["A", "B", "C"] as const;

export interface RiskParams {
  revenueAdvanceBps: bigint;
  bondMultiple: bigint;
  tierCaps: [bigint, bigint, bigint];
  maxLinePoolBps: bigint;
  maxSupplierBps: bigint;
  maxUtilizationBps: bigint;
  tierFeeBps: [bigint, bigint, bigint];
  feeKinkBps: bigint;
  feeMaxSurchargeBps: bigint;
  insuranceCutBps: bigint;
}

export const DEFAULT_PARAMS: RiskParams = {
  revenueAdvanceBps: 5_000n,
  bondMultiple: 5n,
  tierCaps: [50_000_000_000n, 20_000_000_000n, 5_000_000_000n],
  maxLinePoolBps: 500n,
  maxSupplierBps: 2_000n,
  maxUtilizationBps: 8_000n,
  tierFeeBps: [400n, 700n, 1_200n],
  feeKinkBps: 7_000n,
  feeMaxSurchargeBps: 600n,
  insuranceCutBps: 1_000n,
};

const min = (...v: bigint[]) => v.reduce((a, b) => (b < a ? b : a));
const mulDivDown = (a: bigint, b: bigint, d: bigint) => (a * b) / d;
const mulDivUp = (a: bigint, b: bigint, d: bigint) => (a * b + d - 1n) / d;
export const bpsOf = (amount: bigint, bps: bigint) => mulDivDown(amount, bps, BPS);

export const totalAssets = (idle: bigint, outstanding: bigint, provisions: bigint) => {
  const g = idle + outstanding;
  return g > provisions ? g - provisions : 0n;
};
export const sharesForDeposit = (amount: bigint, ta: bigint, ts: bigint) =>
  mulDivDown(amount, ts + VIRTUAL_SHARES, ta + VIRTUAL_ASSETS);
export const assetsForShares = (shares: bigint, ta: bigint, ts: bigint) =>
  mulDivDown(shares, ta + VIRTUAL_ASSETS, ts + VIRTUAL_SHARES);
export const utilizationBps = (idle: bigint, outstanding: bigint) => {
  const t = idle + outstanding;
  return t === 0n ? 0n : mulDivUp(outstanding, BPS, t);
};

export const rampBps = (cycles: number) => [2_500n, 5_000n, 7_500n][cycles] ?? 10_000n;

export function creditLimit(p: RiskParams, rev: bigint, bond: bigint, tier: Tier, nav: bigint, cycles: number) {
  const base = min(bpsOf(rev, p.revenueAdvanceBps), bond * p.bondMultiple, p.tierCaps[tier], bpsOf(nav, p.maxLinePoolBps));
  return bpsOf(base, rampBps(cycles));
}

export function drawFeeBps(p: RiskParams, tier: Tier, utilAfter: bigint) {
  const base = p.tierFeeBps[tier];
  if (utilAfter <= p.feeKinkBps) return base;
  const over = min(utilAfter, BPS) - p.feeKinkBps;
  const span = BPS - p.feeKinkBps;
  return base + (span === 0n ? p.feeMaxSurchargeBps : (p.feeMaxSurchargeBps * over) / span);
}

export type DrawCheck = "Ok" | "ExceedsLimit" | "ExceedsUtilization" | "ExceedsSupplierCap" | "InsufficientLiquidity";

export function checkDraw(
  p: RiskParams, amount: bigint, limit: bigint, linePrincipal: bigint,
  idle: bigint, outstanding: bigint, supplierOutstanding: bigint,
): DrawCheck {
  if (amount > idle) return "InsufficientLiquidity";
  if (linePrincipal + amount > limit) return "ExceedsLimit";
  if (utilizationBps(idle - amount, outstanding + amount) > p.maxUtilizationBps) return "ExceedsUtilization";
  const newOut = outstanding + amount;
  const newSup = supplierOutstanding + amount;
  if (newSup > bpsOf(newOut, p.maxSupplierBps) && newOut > 0n && supplierOutstanding > 0n) return "ExceedsSupplierCap";
  return "Ok";
}

export interface SweepSplit {
  toPoolPrincipal: bigint;
  toPoolFee: bigint;
  toInsurance: bigint;
  toReserve: bigint;
  toAgent: bigint;
}

export function sweepSplit(
  p: RiskParams, amount: bigint, principalOwed: bigint, feeOwed: bigint,
  repayBps: bigint, holdbackBps: bigint, reserveBal: bigint, reserveTarget: bigint, seizeAll: boolean,
): SweepSplit {
  const owed = principalOwed + feeOwed;
  const repay = min(seizeAll ? amount : bpsOf(amount, repayBps), owed);
  let pp = 0n, fp = 0n;
  if (owed > 0n) {
    pp = min(mulDivDown(repay, principalOwed, owed), principalOwed);
    fp = min(repay - pp, feeOwed);
    pp = min(repay - fp, principalOwed);
  }
  const repaid = pp + fp;
  const toInsurance = bpsOf(fp, p.insuranceCutBps);
  const afterRepay = amount - repaid;
  const room = reserveTarget > reserveBal ? reserveTarget - reserveBal : 0n;
  const toReserve = min(seizeAll ? afterRepay : bpsOf(amount, holdbackBps), room, afterRepay);
  const toAgent = seizeAll && owed > repaid ? 0n : afterRepay - toReserve;
  return { toPoolPrincipal: pp, toPoolFee: fp - toInsurance, toInsurance, toReserve, toAgent };
}

export const provisionForFrozen = (principal: bigint, bond: bigint, reserve: bigint) => {
  const c = bond + reserve;
  return principal > c ? principal - c : 0n;
};

export function lossWaterfall(loss: bigint, bond: bigint, reserve: bigint, insurance: bigint, junior: bigint) {
  let left = loss;
  const take = (cap: bigint) => { const t = min(left, cap); left -= t; return t; };
  const fromBond = take(bond), fromReserve = take(reserve), fromInsurance = take(insurance), fromJunior = take(junior);
  return { fromBond, fromReserve, fromInsurance, fromJunior, toSenior: left };
}

/** Format raw USDC (6 decimals) */
export const usdc = (raw: bigint, dp = 2) => {
  const neg = raw < 0n; const v = neg ? -raw : raw;
  const whole = v / 1_000_000n; const frac = (v % 1_000_000n).toString().padStart(6, "0").slice(0, dp);
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${dp ? "." + frac : ""}`;
};
export const toRaw = (n: number) => BigInt(Math.round(n * 1_000_000));
