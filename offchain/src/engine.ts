/**
 * In-memory model of the Runway on-chain program.
 *
 * Mirrors programs/runway instruction-by-instruction (same math via math.ts,
 * same error names as RunwayError), with explicit token balances so that
 * conservation and accounting invariants can be fuzz-tested off-chain.
 * Powers the dashboard's demo mode and the protocol tests.
 */
import * as M from "./math.ts";
import type { Tier } from "./math.ts";

export const SLOTS_PER_DAY = 432_000; // 200ms slots (post-Alpenglow target)

export interface OpsParams {
  repayBps: bigint;
  holdbackBps: bigint;
  reserveTargetBps: bigint;
  minBond: bigint;
  termSlots: number;
  graceSlots: number;
  cooldownSlots: number;
  drawTtlSlots: number;
}

export const DEFAULT_OPS: OpsParams = {
  repayBps: 1_500n,
  holdbackBps: 500n,
  reserveTargetBps: 1_000n,
  minBond: M.toRaw(100),
  termSlots: 30 * SLOTS_PER_DAY,
  graceSlots: 7 * SLOTS_PER_DAY,
  cooldownSlots: 1 * SLOTS_PER_DAY,
  drawTtlSlots: 14 * SLOTS_PER_DAY,
};

export type LineStatus = "Active" | "Late" | "Frozen" | "Defaulted" | "Closed";

export interface Line {
  agent: string;
  status: LineStatus;
  tier: Tier;
  score: number;
  verifiedRevenue30d: bigint;
  riskFlags: number;
  limit: bigint;
  bond: bigint;
  reserve: bigint;
  principalOwed: bigint;
  feeOwed: bigint;
  provision: bigint;
  dueSlot: number;
  repaidCycles: number;
  openDraws: number;
  writtenOff: bigint;
  totalDrawn: bigint;
  totalRepaid: bigint;
  lockbox: bigint; // token balance
  payToIsLockbox: boolean; // what the agent's live x402 endpoint advertises
  nonce: number;
}

export interface Draw {
  id: string;
  agent: string;
  supplier: string;
  amount: bigint;
  settled: bigint;
  feeBps: bigint;
  expirySlot: number;
  closed: boolean;
  escrow: bigint;
}

export interface Supplier {
  id: string;
  name: string;
  approved: boolean;
  outstanding: bigint;
  wallet: bigint;
}

export interface Event {
  slot: number;
  seq: number;
  kind: string;
  text: string;
  tone: "info" | "good" | "warn" | "bad";
  sig: string;
  agent?: string;
  amount?: bigint;
}

export class RunwayError extends Error {
  constructor(public code: string, msg?: string) {
    super(msg ? `${code}: ${msg}` : code);
  }
}

export class Engine {
  p = M.DEFAULT_PARAMS;
  ops = DEFAULT_OPS;
  slot = 300_000_000;
  paused = false;

  pool = {
    idle: 0n, outstanding: 0n, provisions: 0n, insurance: 0n,
    shareSupply: 0n, pendingShares: 0n, totalFees: 0n, totalLosses: 0n,
  };
  vault = 0n;
  insuranceVault = 0n;

  lenders = new Map<string, { usdc: bigint; shares: bigint; request?: { shares: bigint; unlock: number } }>();
  lines = new Map<string, Line>();
  draws = new Map<string, Draw>();
  suppliers = new Map<string, Supplier>();
  agentWallets = new Map<string, bigint>();
  external = { revenueIn: 0n, diverted: 0n };

  events: Event[] = [];
  /** Every sweep's split, for the lockbox ribbon chart. */
  sweeps: { agent: string; slot: number; amount: bigint; split: M.SweepSplit; seized: boolean; recovery?: boolean }[] = [];
  private seq = 0;
  /** total tokens minted into the model (lender funding + agent funding + revenue) */
  minted = 0n;

  private log(kind: string, text: string, tone: Event["tone"] = "info", agent?: string, amount?: bigint) {
    const sig = (this.seq * 2654435761 + this.slot).toString(36).padStart(10, "x") + Math.abs(hash(kind + this.seq)).toString(36);
    this.events.push({ slot: this.slot, seq: this.seq++, kind, text, tone, sig: sig.slice(0, 16), agent, amount });
  }

  nav() { return M.totalAssets(this.pool.idle, this.pool.outstanding, this.pool.provisions); }
  supply() { return this.pool.shareSupply + this.pool.pendingShares; }
  sharePrice() { return M.assetsForShares(1_000_000n, this.nav(), this.supply()); }
  utilization() { return M.utilizationBps(this.pool.idle, this.pool.outstanding); }
  advance(slots: number) { this.slot += slots; }
  advanceDays(d: number) { this.advance(Math.round(d * SLOTS_PER_DAY)); }

  // ------------------------------------------------------------ setup helpers
  fundLender(id: string, amt: bigint) {
    const l = this.lenders.get(id) ?? { usdc: 0n, shares: 0n };
    l.usdc += amt; this.minted += amt; this.lenders.set(id, l);
  }
  fundAgent(agent: string, amt: bigint) {
    this.agentWallets.set(agent, (this.agentWallets.get(agent) ?? 0n) + amt); this.minted += amt;
  }
  registerSupplier(id: string, name: string) {
    this.suppliers.set(id, { id, name, approved: true, outstanding: 0n, wallet: 0n });
    this.log("register_supplier", `Supplier approved: ${name}`, "info");
  }
  setSupplierApproved(id: string, approved: boolean) { this.sup(id).approved = approved; }

  private sup(id: string) { const s = this.suppliers.get(id); if (!s) throw new RunwayError("AccountNotFound", id); return s; }
  line(agent: string) { const l = this.lines.get(agent); if (!l) throw new RunwayError("AccountNotFound", agent); return l; }

  // ------------------------------------------------------------ lenders
  deposit(lender: string, amount: bigint) {
    if (this.paused) throw new RunwayError("Paused");
    if (amount <= 0n) throw new RunwayError("ZeroAmount");
    const l = this.lenders.get(lender); if (!l || l.usdc < amount) throw new RunwayError("InsufficientFunds");
    const shares = M.sharesForDeposit(amount, this.nav(), this.supply());
    if (shares === 0n) throw new RunwayError("ZeroAmount");
    l.usdc -= amount; this.vault += amount; this.pool.idle += amount;
    l.shares += shares; this.pool.shareSupply += shares;
    this.log("deposit", `${lender} deposited ${M.usdc(amount, 0)} USDC → ${M.usdc(shares, 0)} shares`, "good", undefined, amount);
    return shares;
  }

  requestWithdraw(lender: string, shares: bigint) {
    const l = this.lenders.get(lender);
    if (!l || l.shares < shares || shares <= 0n) throw new RunwayError("ZeroAmount");
    if (l.request) throw new RunwayError("AccountAlreadyInUse");
    l.shares -= shares; this.pool.shareSupply -= shares; this.pool.pendingShares += shares;
    l.request = { shares, unlock: this.slot + this.ops.cooldownSlots };
    this.log("request_withdraw", `${lender} queued ${M.usdc(shares, 0)} shares (cooldown 1 day)`, "info");
  }

  claimWithdraw(lender: string) {
    const l = this.lenders.get(lender);
    if (!l?.request) throw new RunwayError("AccountNotFound");
    if (this.slot < l.request.unlock) throw new RunwayError("CooldownActive");
    const amount = M.assetsForShares(l.request.shares, this.nav(), this.supply());
    if (amount > this.pool.idle) throw new RunwayError("InsufficientLiquidity");
    this.vault -= amount; this.pool.idle -= amount; l.usdc += amount;
    this.pool.pendingShares -= l.request.shares; l.request = undefined;
    this.log("claim_withdraw", `${lender} withdrew ${M.usdc(amount)} USDC`, "info", undefined, amount);
    return amount;
  }

  // ------------------------------------------------------------ credit lines
  openLine(agent: string, s: { tier: Tier | null; score: number; verifiedRevenue30d: bigint; flags: number }, bond: bigint) {
    if (this.paused) throw new RunwayError("Paused");
    if (this.lines.has(agent)) throw new RunwayError("AccountAlreadyInUse");
    if (s.tier === null) throw new RunwayError("HardRiskFlag", "scorer declined this agent; no signature issued");
    if (s.flags & 0b100001) throw new RunwayError("HardRiskFlag");
    if (bond < this.ops.minBond) throw new RunwayError("BondTooSmall");
    const w = this.agentWallets.get(agent) ?? 0n; if (w < bond) throw new RunwayError("InsufficientFunds");
    const limit = M.creditLimit(this.p, s.verifiedRevenue30d, bond, s.tier, this.nav(), 0);
    if (limit === 0n) throw new RunwayError("ZeroLimit");
    this.agentWallets.set(agent, w - bond);
    this.lines.set(agent, {
      agent, status: "Active", tier: s.tier, score: s.score, verifiedRevenue30d: s.verifiedRevenue30d, riskFlags: s.flags,
      limit, bond, reserve: 0n, principalOwed: 0n, feeOwed: 0n, provision: 0n, dueSlot: 0, repaidCycles: 0, openDraws: 0,
      writtenOff: 0n, totalDrawn: 0n, totalRepaid: 0n, lockbox: 0n, payToIsLockbox: true, nonce: 1,
    });
    this.log("open_line", `${agent} opened Tier ${M.TIER_NAMES[s.tier]} line · limit ${M.usdc(limit, 0)} · bond ${M.usdc(bond, 0)}`, "good", agent, limit);
    return limit;
  }

  private recomputeLimit(l: Line) {
    l.limit = M.creditLimit(this.p, l.verifiedRevenue30d, l.bond, l.tier, this.nav(), l.repaidCycles);
  }

  // ------------------------------------------------------------ draws
  draw(agent: string, supplierId: string, amount: bigint) {
    if (this.paused) throw new RunwayError("Paused");
    if (amount <= 0n) throw new RunwayError("ZeroAmount");
    const l = this.line(agent);
    if (l.status !== "Active") throw new RunwayError("LineNotActive");
    const s = this.suppliers.get(supplierId);
    if (!s) throw new RunwayError("AccountNotInitialized", "destination is not a registered supplier PDA");
    if (!s.approved) throw new RunwayError("SupplierNotApproved");
    const chk = M.checkDraw(this.p, amount, l.limit, l.principalOwed, this.pool.idle, this.pool.outstanding, s.outstanding);
    if (chk !== "Ok") throw new RunwayError(chk);
    const util = M.utilizationBps(this.pool.idle - amount, this.pool.outstanding + amount);
    const feeBps = M.drawFeeBps(this.p, l.tier, util);
    const fee = M.bpsOf(amount, feeBps);
    this.vault -= amount; this.pool.idle -= amount; this.pool.outstanding += amount;
    s.outstanding += amount;
    if (l.principalOwed + l.feeOwed === 0n) l.dueSlot = this.slot + this.ops.termSlots;
    l.principalOwed += amount; l.feeOwed += fee; l.totalDrawn += amount; l.openDraws += 1;
    const id = `${agent}#${this.draws.size}`;
    this.draws.set(id, { id, agent, supplier: supplierId, amount, settled: 0n, feeBps, expirySlot: this.slot + this.ops.drawTtlSlots, closed: false, escrow: amount });
    this.log("draw", `${agent} drew ${M.usdc(amount, 0)} → escrow for ${s.name} · fee ${(Number(feeBps) / 100).toFixed(2)}%`, "info", agent, amount);
    return id;
  }

  settle(drawId: string, cumulative: bigint) {
    const d = this.draws.get(drawId); if (!d) throw new RunwayError("AccountNotFound");
    if (d.closed) throw new RunwayError("DrawClosed");
    if (cumulative <= d.settled || cumulative > d.amount) throw new RunwayError("BadSettlement");
    const delta = cumulative - d.settled;
    const s = this.sup(d.supplier);
    d.escrow -= delta; s.wallet += delta; s.outstanding -= delta; d.settled = cumulative;
    this.log("settle_draw", `${s.name} settled ${M.usdc(delta)} of compute for ${d.agent}`, "info", d.agent, delta);
  }

  closeDraw(drawId: string, caller: string) {
    const d = this.draws.get(drawId); if (!d) throw new RunwayError("AccountNotFound");
    if (d.closed) throw new RunwayError("DrawClosed");
    if (caller !== d.agent && this.slot <= d.expirySlot) throw new RunwayError("DrawNotExpired");
    const unused = d.amount - d.settled;
    const refund = M.bpsOf(unused, d.feeBps);
    const l = this.line(d.agent); const s = this.sup(d.supplier);
    // If revenue already repaid principal that was still sitting in escrow, only the
    // still-owed part goes back to lenders; the excess is the agent's overpayment.
    const toPool = unused < l.principalOwed ? unused : l.principalOwed;
    const toAgent = unused - toPool;
    d.escrow -= unused; this.vault += toPool; this.pool.idle += toPool; this.pool.outstanding -= toPool;
    if (toAgent > 0n) this.agentWallets.set(d.agent, (this.agentWallets.get(d.agent) ?? 0n) + toAgent);
    l.principalOwed -= toPool; l.feeOwed = l.feeOwed > refund ? l.feeOwed - refund : 0n; l.openDraws -= 1;
    if (l.principalOwed + l.feeOwed === 0n) l.dueSlot = 0;
    s.outstanding -= unused; d.closed = true;
    this.rebook(l);
    this.log("close_draw", `Draw closed · ${M.usdc(unused)} unused returned to pool (not to agent)`, "good", d.agent, unused);
  }

  // ------------------------------------------------------------ revenue
  /** An x402 buyer pays the agent. Lands in the lockbox only if payTo still points at it. */
  receiveRevenue(agent: string, amount: bigint) {
    this.minted += amount; this.external.revenueIn += amount;
    const l = this.lines.get(agent);
    if (l && l.payToIsLockbox && l.status !== "Closed") l.lockbox += amount;
    else { this.agentWallets.set(agent, (this.agentWallets.get(agent) ?? 0n) + amount); if (l) this.external.diverted += amount; }
  }

  sweep(agent: string) {
    const l = this.line(agent);
    const amount = l.lockbox;
    if (amount === 0n) throw new RunwayError("NothingToSweep");
    if (l.status === "Defaulted") {
      const rec = amount < l.writtenOff ? amount : l.writtenOff;
      l.lockbox = 0n; this.vault += rec; this.pool.idle += rec;
      this.pool.totalLosses = this.pool.totalLosses > rec ? this.pool.totalLosses - rec : 0n;
      l.writtenOff -= rec; l.totalRepaid += rec;
      this.sweeps.push({ agent, slot: this.slot, amount, seized: true, recovery: true, split: { toPoolPrincipal: rec, toPoolFee: 0n, toInsurance: 0n, toReserve: 0n, toAgent: amount - rec } });
      this.agentWallets.set(agent, (this.agentWallets.get(agent) ?? 0n) + amount - rec);
      this.log("sweep", `Recovery sweep: ${M.usdc(rec)} back to lenders from defaulted ${agent}`, "good", agent, rec);
      return;
    }
    const seize = l.status === "Late" || l.status === "Frozen";
    const target = M.bpsOf(l.limit, this.ops.reserveTargetBps);
    const s = M.sweepSplit(this.p, amount, l.principalOwed, l.feeOwed, this.ops.repayBps, this.ops.holdbackBps, l.reserve, target, seize);
    l.lockbox = 0n;
    this.sweeps.push({ agent, slot: this.slot, amount, split: s, seized: seize });
    this.vault += s.toPoolPrincipal + s.toPoolFee; this.pool.idle += s.toPoolPrincipal + s.toPoolFee;
    this.insuranceVault += s.toInsurance; this.pool.insurance += s.toInsurance;
    this.pool.outstanding -= s.toPoolPrincipal;
    this.pool.totalFees += s.toPoolFee + s.toInsurance;
    l.reserve += s.toReserve;
    this.agentWallets.set(agent, (this.agentWallets.get(agent) ?? 0n) + s.toAgent);
    l.principalOwed -= s.toPoolPrincipal; l.feeOwed -= s.toPoolFee + s.toInsurance;
    const repaid = s.toPoolPrincipal + s.toPoolFee + s.toInsurance;
    l.totalRepaid += repaid;
    this.log("sweep", `Sweep ${M.usdc(amount)}: ${M.usdc(repaid)} to lenders${seize ? " (SEIZED)" : ""}, ${M.usdc(s.toReserve)} reserve, ${M.usdc(s.toAgent)} to agent`, seize ? "warn" : "info", agent, repaid);
    if (l.principalOwed + l.feeOwed === 0n && repaid > 0n) {
      l.repaidCycles += 1; l.dueSlot = 0;
      if (l.status === "Late") l.status = "Active";
      const before = l.limit; this.recomputeLimit(l);
      this.log("cycle_repaid", `${agent} fully repaid · limit ${M.usdc(before, 0)} → ${M.usdc(l.limit, 0)}`, "good", agent, l.limit);
    }
    this.rebook(l);
    return s;
  }

  // ------------------------------------------------------------ risk lifecycle
  private rebook(l: Line) {
    const target = l.status === "Frozen" ? M.provisionForFrozen(l.principalOwed, l.bond, l.reserve) : 0n;
    this.pool.provisions = this.pool.provisions - l.provision + target;
    l.provision = target;
  }

  markLate(agent: string) {
    const l = this.line(agent);
    if (l.status !== "Active") throw new RunwayError("BadLineState");
    if (!(l.principalOwed + l.feeOwed > 0n && l.dueSlot > 0 && this.slot > l.dueSlot)) throw new RunwayError("NotPastDue");
    l.status = "Late";
    this.log("mark_late", `${agent} is past due → 100% of revenue now seized`, "warn", agent);
  }

  freeze(agent: string, reason: string, by: "watchdog" | "guardian" | string = "watchdog") {
    if (by !== "watchdog" && by !== "guardian") throw new RunwayError("Unauthorized");
    const l = this.line(agent);
    if (l.status !== "Active" && l.status !== "Late") throw new RunwayError("BadLineState");
    l.status = "Frozen"; this.rebook(l);
    this.log("freeze", `${agent} FROZEN (${reason}) · provision ${M.usdc(l.provision)} booked`, "bad", agent, l.provision);
  }

  unfreeze(agent: string) {
    const l = this.line(agent);
    if (l.status !== "Frozen") throw new RunwayError("BadLineState");
    const pastDue = l.principalOwed + l.feeOwed > 0n && l.dueSlot > 0 && this.slot > l.dueSlot;
    l.status = pastDue ? "Late" : "Active"; this.rebook(l);
    this.log("unfreeze", `${agent} unfrozen`, "info", agent);
  }

  defaultLine(agent: string) {
    const l = this.line(agent);
    if (l.status !== "Late" && l.status !== "Frozen") throw new RunwayError("BadLineState");
    if (l.openDraws > 0) throw new RunwayError("OpenDraws");
    if (l.principalOwed === 0n) throw new RunwayError("BadLineState");
    if (!(l.dueSlot > 0 && this.slot > l.dueSlot + this.ops.graceSlots)) throw new RunwayError("GraceActive");
    const principal = l.principalOwed;
    const fromLockbox = l.lockbox < principal ? l.lockbox : principal;
    l.lockbox -= fromLockbox;
    const loss = principal - fromLockbox;
    const w = M.lossWaterfall(loss, l.bond, l.reserve, this.pool.insurance, 0n);
    const bondLeft = l.bond - w.fromBond, reserveLeft = l.reserve - w.fromReserve;
    const recovered = fromLockbox + w.fromBond + w.fromReserve + w.fromInsurance;
    this.vault += recovered; this.pool.idle += recovered;
    this.insuranceVault += bondLeft + reserveLeft - w.fromInsurance;
    this.pool.insurance += bondLeft + reserveLeft - w.fromInsurance;
    this.pool.outstanding -= principal;
    this.pool.provisions -= l.provision; l.provision = 0n;
    this.pool.totalLosses += w.toSenior;
    l.writtenOff = w.toSenior; l.principalOwed = 0n; l.feeOwed = 0n; l.bond = 0n; l.reserve = 0n; l.limit = 0n;
    l.status = "Defaulted";
    this.log("default_line", `${agent} DEFAULTED · loss ${M.usdc(loss)} absorbed: bond ${M.usdc(w.fromBond)}, reserve ${M.usdc(w.fromReserve)}, insurance ${M.usdc(w.fromInsurance)}, lenders ${M.usdc(w.toSenior)}`, "bad", agent, loss);
    return w;
  }

  closeLine(agent: string) {
    const l = this.line(agent);
    if (l.status !== "Active") throw new RunwayError("BadLineState");
    if (l.openDraws > 0) throw new RunwayError("OpenDraws");
    if (l.principalOwed + l.feeOwed > 0n) throw new RunwayError("StillOwes");
    if (l.lockbox > 0n) throw new RunwayError("BadLineState");
    this.agentWallets.set(agent, (this.agentWallets.get(agent) ?? 0n) + l.bond + l.reserve);
    this.log("close_line", `${agent} closed line · bond ${M.usdc(l.bond)} + reserve ${M.usdc(l.reserve)} returned`, "good", agent);
    l.bond = 0n; l.reserve = 0n; l.limit = 0n; l.status = "Closed";
  }

  // ------------------------------------------------------------ invariants
  /** Throws if any accounting invariant is broken. */
  checkInvariants() {
    const fail = (m: string) => { throw new Error(`INVARIANT: ${m}`); };
    if (this.vault !== this.pool.idle) fail(`vault ${this.vault} != idle ${this.pool.idle}`);
    if (this.insuranceVault !== this.pool.insurance) fail("insurance vault mismatch");
    let escrow = 0n, consumed = 0n;
    for (const d of this.draws.values()) { escrow += d.escrow; if (d.escrow < 0n) fail("negative escrow"); }
    let principal = 0n, provisions = 0n;
    for (const l of this.lines.values()) {
      principal += l.principalOwed; provisions += l.provision;
      for (const v of [l.principalOwed, l.feeOwed, l.reserve, l.bond, l.lockbox, l.provision]) if (v < 0n) fail("negative line field");
      if (l.status === "Frozen" && l.provision !== M.provisionForFrozen(l.principalOwed, l.bond, l.reserve)) fail("stale provision");
    }
    if (principal !== this.pool.outstanding) fail(`outstanding ${this.pool.outstanding} != sum principal ${principal}`);
    if (provisions !== this.pool.provisions) fail("provisions mismatch");
    // Token conservation across every balance in the model.
    let total = this.vault + this.insuranceVault + escrow;
    for (const l of this.lenders.values()) total += l.usdc;
    for (const l of this.lines.values()) total += l.bond + l.reserve + l.lockbox;
    for (const s of this.suppliers.values()) { total += s.wallet; consumed += s.wallet; }
    for (const v of this.agentWallets.values()) total += v;
    if (total !== this.minted) fail(`conservation: ${total} != ${this.minted}`);
    void consumed;
  }
}

function hash(s: string) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return h; }
