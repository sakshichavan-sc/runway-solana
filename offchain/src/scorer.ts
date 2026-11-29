/**
 * Runway credit scorer — deterministic, explainable, no ML in the decision path.
 *
 * Input: an agent's x402 inflows + a funding graph (who first funded each wallet).
 * Output: score (0-1000), tier, verified revenue, risk flags (bitmask matching
 * programs/runway/src/state.rs::flags) and human-readable reason codes.
 *
 * Anti-gaming rules (see SECURITY.md threat 1 & 2):
 *  - self-payments and payments from wallets the agent funded are excluded;
 *  - payers sharing a funding root with the agent are excluded (sybil cluster);
 *  - circular flows (agent -> payer -> agent within window) are excluded;
 *  - payers younger than MIN_PAYER_AGE_DAYS are excluded;
 *  - concentration and volatility apply haircuts, not just flags.
 */

export const FLAGS = {
  WASH_TRADING: 1 << 0,
  SHARED_FUNDER: 1 << 1,
  PAYER_CONCENTRATION: 1 << 2,
  YOUNG_PAYERS: 1 << 3,
  VOLATILE_REVENUE: 1 << 4,
  PRIOR_DEFAULT: 1 << 5,
} as const;
export const HARD_FLAGS = FLAGS.WASH_TRADING | FLAGS.PRIOR_DEFAULT;

export const DAY = 86_400;
export const MIN_PAYER_AGE_DAYS = 7;
export const WINDOW_DAYS = 30;

export interface Payment {
  sig: string;
  ts: number; // unix seconds
  from: string;
  to: string;
  amount: bigint; // raw USDC
}

export interface WalletInfo {
  address: string;
  funder: string | null; // first wallet that sent SOL/USDC to it
  firstSeenTs: number;
}

export interface ScoreInput {
  agent: string;
  now: number;
  payments: Payment[]; // all observed transfers touching the agent or its payers
  wallets: Map<string, WalletInfo>;
  priorDefault?: boolean;
  escrowsHonored?: number;
  /** Exchange hot wallets, faucets, bridges: shared by everyone, so never treated as a sybil root. */
  publicFunders?: Set<string>;
}

export interface Reason {
  code: string;
  impact: "positive" | "negative" | "neutral";
  detail: string;
}

export interface ScoreResult {
  agent: string;
  score: number;
  tier: 0 | 1 | 2 | null; // null = declined
  grossRevenue30d: bigint;
  eligibleRevenue30d: bigint;
  verifiedRevenue30d: bigint; // after haircuts — this is what the chain sees
  flags: number;
  flagNames: string[];
  reasons: Reason[];
  features: {
    uniquePayers: number;
    eligiblePayers: number;
    topPayerShare: number;
    hhi: number;
    weeklyCv: number;
    medianPayerAgeDays: number;
    excludedShare: number;
    excluded: { self: bigint; sharedFunder: bigint; circular: bigint; young: bigint };
  };
  weekly: number[]; // eligible revenue per week (USDC), oldest first
}

/** Walk funder pointers to the root funding wallet (cycle-safe). */
export function fundingRoot(addr: string, wallets: Map<string, WalletInfo>, pub: Set<string> = new Set(), maxDepth = 8): string {
  let cur = addr;
  const seen = new Set<string>();
  for (let i = 0; i < maxDepth; i++) {
    const w = wallets.get(cur);
    if (!w?.funder || seen.has(w.funder) || pub.has(w.funder)) break;
    seen.add(cur);
    cur = w.funder;
  }
  return cur;
}

/** All ancestors on the funding chain of a wallet. */
function fundingChain(addr: string, wallets: Map<string, WalletInfo>, pub: Set<string> = new Set(), maxDepth = 8): Set<string> {
  const out = new Set<string>();
  let cur: string | null = addr;
  for (let i = 0; i < maxDepth && cur && !pub.has(cur); i++) {
    out.add(cur);
    cur = wallets.get(cur)?.funder ?? null;
    if (cur && out.has(cur)) break;
  }
  return out;
}

const toNum = (raw: bigint) => Number(raw) / 1e6;

export function score(input: ScoreInput): ScoreResult {
  const { agent, now, payments, wallets } = input;
  const pub = input.publicFunders ?? new Set<string>();
  const since = now - WINDOW_DAYS * DAY;
  const agentChain = fundingChain(agent, wallets, pub);
  const agentRoot = fundingRoot(agent, wallets, pub);

  // Wallets that received money FROM the agent in window (for circularity).
  const paidByAgent = new Set(payments.filter((p) => p.from === agent && p.ts >= since).map((p) => p.to));

  const inflows = payments.filter((p) => p.to === agent && p.ts >= since && p.ts <= now);
  const excluded = { self: 0n, sharedFunder: 0n, circular: 0n, young: 0n };
  const eligible: Payment[] = [];
  let gross = 0n;

  for (const p of inflows) {
    gross += p.amount;
    if (p.from === agent) { excluded.self += p.amount; continue; }
    const payerChain = fundingChain(p.from, wallets, pub);
    // Payer funded (directly or transitively) by the agent, or shares a funding root.
    if (payerChain.has(agent) || fundingRoot(p.from, wallets, pub) === agentRoot || [...payerChain].some((a) => agentChain.has(a) && a !== p.from)) {
      excluded.sharedFunder += p.amount; continue;
    }
    if (paidByAgent.has(p.from)) { excluded.circular += p.amount; continue; }
    const w = wallets.get(p.from);
    const ageDays = w ? (p.ts - w.firstSeenTs) / DAY : 0;
    if (ageDays < MIN_PAYER_AGE_DAYS) { excluded.young += p.amount; continue; }
    eligible.push(p);
  }

  const eligibleRev = eligible.reduce((s, p) => s + p.amount, 0n);
  const excludedTotal = excluded.self + excluded.sharedFunder + excluded.circular + excluded.young;
  const excludedShare = gross === 0n ? 0 : toNum(excludedTotal) / toNum(gross);
  const washShare = gross === 0n ? 0 : toNum(excluded.self + excluded.sharedFunder + excluded.circular) / toNum(gross);

  // Concentration
  const byPayer = new Map<string, bigint>();
  for (const p of eligible) byPayer.set(p.from, (byPayer.get(p.from) ?? 0n) + p.amount);
  const shares = [...byPayer.values()].map((v) => (eligibleRev === 0n ? 0 : toNum(v) / toNum(eligibleRev)));
  const hhi = shares.reduce((s, x) => s + x * x, 0);
  const topShare = shares.length ? Math.max(...shares) : 0;

  // Stability: coefficient of variation of weekly eligible revenue (4 full weeks + remainder)
  const weeks = [0, 0, 0, 0, 0];
  for (const p of eligible) {
    const idx = Math.min(4, Math.floor((p.ts - since) / (7 * DAY)));
    weeks[idx] += toNum(p.amount);
  }
  const full = weeks.slice(0, 4);
  const mean = full.reduce((a, b) => a + b, 0) / 4;
  const sd = Math.sqrt(full.reduce((s, x) => s + (x - mean) ** 2, 0) / 4);
  const cv = mean === 0 ? 1 : sd / mean;

  // Payer age
  const ages = [...byPayer.keys()].map((a) => (now - (wallets.get(a)?.firstSeenTs ?? now)) / DAY).sort((a, b) => a - b);
  const medianAge = ages.length ? ages[Math.floor(ages.length / 2)] : 0;

  // Flags
  let flags = 0;
  if (washShare > 0.3) flags |= FLAGS.WASH_TRADING;
  if (toNum(excluded.sharedFunder) > 0.2 * toNum(gross || 1n)) flags |= FLAGS.SHARED_FUNDER;
  if (topShare > 0.4) flags |= FLAGS.PAYER_CONCENTRATION;
  if (medianAge < 14) flags |= FLAGS.YOUNG_PAYERS;
  if (cv > 0.6) flags |= FLAGS.VOLATILE_REVENUE;
  if (input.priorDefault) flags |= FLAGS.PRIOR_DEFAULT;

  // Haircuts on eligible revenue -> verified revenue (bps)
  let haircutBps = 10_000n;
  if (flags & FLAGS.PAYER_CONCENTRATION) haircutBps -= 2_500n;
  if (flags & FLAGS.VOLATILE_REVENUE) haircutBps -= 2_000n;
  if (flags & FLAGS.YOUNG_PAYERS) haircutBps -= 1_500n;
  if (flags & FLAGS.SHARED_FUNDER) haircutBps -= 2_000n;
  if (haircutBps < 2_000n) haircutBps = 2_000n;
  const verified = (eligibleRev * haircutBps) / 10_000n;

  // Score components (0-1000)
  const revUsd = toNum(verified);
  const sRevenue = Math.min(300, Math.round(60 * Math.log10(1 + revUsd))); // $100k -> 300
  const sDiversity = Math.round(250 * Math.min(1, byPayer.size / 40) * (1 - Math.min(1, hhi * 2)));
  const sStability = Math.round(200 * Math.max(0, 1 - cv));
  const sAge = Math.round(150 * Math.min(1, medianAge / 60));
  const sHistory = Math.min(100, (input.escrowsHonored ?? 0) * 10);
  let total = sRevenue + sDiversity + sStability + sAge + sHistory;
  if (flags & HARD_FLAGS) total = Math.min(total, 200);
  total = Math.max(0, Math.min(1000, total));

  const tier: ScoreResult["tier"] = flags & HARD_FLAGS ? null : total >= 750 ? 0 : total >= 550 ? 1 : total >= 350 ? 2 : null;

  const fmt = (v: bigint) => `$${toNum(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  const reasons: Reason[] = [];
  reasons.push({ code: "REV", impact: revUsd > 1000 && !(flags & HARD_FLAGS) ? "positive" : flags & HARD_FLAGS ? "negative" : "neutral", detail: `Verified 30-day revenue ${fmt(verified)} (gross ${fmt(gross)})` });
  reasons.push({ code: "DIV", impact: byPayer.size >= 20 ? "positive" : "negative", detail: `${byPayer.size} eligible payers; top payer ${(topShare * 100).toFixed(0)}% of revenue` });
  reasons.push({ code: "STB", impact: cv <= 0.35 ? "positive" : cv <= 0.6 ? "neutral" : "negative", detail: `Weekly revenue variation ${(cv * 100).toFixed(0)}%` });
  reasons.push({ code: "AGE", impact: medianAge >= 30 ? "positive" : "negative", detail: `Median payer wallet age ${medianAge.toFixed(0)} days` });
  if (excluded.self > 0n) reasons.push({ code: "SELF", impact: "negative", detail: `${fmt(excluded.self)} excluded: agent paid itself` });
  if (excluded.sharedFunder > 0n) reasons.push({ code: "SYBIL", impact: "negative", detail: `${fmt(excluded.sharedFunder)} excluded: payers funded from the agent's own funding root` });
  if (excluded.circular > 0n) reasons.push({ code: "LOOP", impact: "negative", detail: `${fmt(excluded.circular)} excluded: circular flows (agent paid these payers back)` });
  if (excluded.young > 0n) reasons.push({ code: "NEW", impact: "negative", detail: `${fmt(excluded.young)} excluded: payer wallets younger than ${MIN_PAYER_AGE_DAYS} days` });
  if (input.priorDefault) reasons.push({ code: "DEFAULT", impact: "negative", detail: "Prior Runway default on record" });
  if (tier === null) reasons.push({ code: "DECLINE", impact: "negative", detail: flags & HARD_FLAGS ? "Declined: hard risk flag" : "Declined: score below 350" });

  const flagNames = Object.entries(FLAGS).filter(([, b]) => flags & b).map(([k]) => k);

  return {
    agent, score: total, tier, grossRevenue30d: gross, eligibleRevenue30d: eligibleRev, verifiedRevenue30d: verified,
    flags, flagNames, reasons,
    features: {
      uniquePayers: new Set(inflows.map((p) => p.from)).size, eligiblePayers: byPayer.size,
      topPayerShare: topShare, hhi, weeklyCv: cv, medianPayerAgeDays: medianAge, excludedShare, excluded,
    },
    weekly: weeks.map((w) => Math.round(w * 100) / 100),
  };
}
