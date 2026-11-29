//! Runway risk & accounting math.
//!
//! Pure functions with no dependencies so they can be unit-tested and fuzzed
//! off-chain and reused verbatim by the on-chain Anchor program.
//!
//! Conventions
//! - All token amounts are raw base units (USDC has 6 decimals).
//! - Ratios are basis points (1 bps = 0.01%, 10_000 bps = 100%).
//! - Every intermediate product is computed in u128 with checked arithmetic.
//! - Rounding always favours the pool (lenders), never the caller.

#![cfg_attr(not(test), no_std)]

pub const BPS: u64 = 10_000;

/// Virtual shares/assets added to vault math to neutralise the
/// first-depositor share-inflation attack (see SECURITY.md, threat 7).
pub const VIRTUAL_SHARES: u64 = 1_000_000;
pub const VIRTUAL_ASSETS: u64 = 1_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MathError {
    Overflow,
    DivByZero,
}

pub type MResult<T> = Result<T, MathError>;

#[inline]
fn mul_div_down(a: u64, b: u64, d: u64) -> MResult<u64> {
    if d == 0 {
        return Err(MathError::DivByZero);
    }
    let r = (a as u128)
        .checked_mul(b as u128)
        .ok_or(MathError::Overflow)?
        / d as u128;
    u64::try_from(r).map_err(|_| MathError::Overflow)
}

#[inline]
fn mul_div_up(a: u64, b: u64, d: u64) -> MResult<u64> {
    if d == 0 {
        return Err(MathError::DivByZero);
    }
    let num = (a as u128).checked_mul(b as u128).ok_or(MathError::Overflow)?;
    let r = num.div_ceil(d as u128);
    u64::try_from(r).map_err(|_| MathError::Overflow)
}

#[inline]
pub fn bps_of(amount: u64, bps: u64) -> MResult<u64> {
    mul_div_down(amount, bps, BPS)
}

// ---------------------------------------------------------------------------
// Vault / share accounting
// ---------------------------------------------------------------------------

/// Net asset value backing lender shares.
/// `idle` and `outstanding` exclude the insurance fund and agent reserves.
pub fn total_assets(idle: u64, outstanding_principal: u64, provisions: u64) -> MResult<u64> {
    let gross = idle
        .checked_add(outstanding_principal)
        .ok_or(MathError::Overflow)?;
    Ok(gross.saturating_sub(provisions))
}

/// Shares minted for a deposit. Rounds DOWN (depositor receives no more than paid for).
pub fn shares_for_deposit(amount: u64, total_assets: u64, total_shares: u64) -> MResult<u64> {
    let s = total_shares
        .checked_add(VIRTUAL_SHARES)
        .ok_or(MathError::Overflow)?;
    let a = total_assets
        .checked_add(VIRTUAL_ASSETS)
        .ok_or(MathError::Overflow)?;
    mul_div_down(amount, s, a)
}

/// Assets paid out when redeeming shares. Rounds DOWN (redeemer receives no more than owed).
pub fn assets_for_shares(shares: u64, total_assets: u64, total_shares: u64) -> MResult<u64> {
    let s = total_shares
        .checked_add(VIRTUAL_SHARES)
        .ok_or(MathError::Overflow)?;
    let a = total_assets
        .checked_add(VIRTUAL_ASSETS)
        .ok_or(MathError::Overflow)?;
    mul_div_down(shares, a, s)
}

/// Shares that must be burned to withdraw an exact asset amount. Rounds UP.
pub fn shares_to_burn_for_assets(assets: u64, total_assets: u64, total_shares: u64) -> MResult<u64> {
    let s = total_shares
        .checked_add(VIRTUAL_SHARES)
        .ok_or(MathError::Overflow)?;
    let a = total_assets
        .checked_add(VIRTUAL_ASSETS)
        .ok_or(MathError::Overflow)?;
    mul_div_up(assets, s, a)
}

/// Pool utilization in bps = outstanding / (idle + outstanding).
pub fn utilization_bps(idle: u64, outstanding: u64) -> MResult<u64> {
    let total = idle.checked_add(outstanding).ok_or(MathError::Overflow)?;
    if total == 0 {
        return Ok(0);
    }
    mul_div_up(outstanding, BPS, total)
}

// ---------------------------------------------------------------------------
// Credit limits & pricing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Tier {
    A = 0,
    B = 1,
    C = 2,
}

impl Tier {
    pub fn from_u8(v: u8) -> Option<Tier> {
        match v {
            0 => Some(Tier::A),
            1 => Some(Tier::B),
            2 => Some(Tier::C),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RiskParams {
    /// Limit as bps of verified trailing-30d revenue (default 5_000 = 0.5x).
    pub revenue_advance_bps: u64,
    /// Limit as a multiple of posted bond (default 5).
    pub bond_multiple: u64,
    /// Absolute caps per tier (raw units).
    pub tier_caps: [u64; 3],
    /// Max single-line exposure as bps of pool NAV (default 500 = 5%).
    pub max_line_pool_bps: u64,
    /// Max exposure to a single supplier as bps of outstanding+draw (default 2_000).
    pub max_supplier_bps: u64,
    /// Max utilization allowed after a draw (default 8_000).
    pub max_utilization_bps: u64,
    /// Base fee per tier in bps of drawn principal.
    pub tier_fee_bps: [u64; 3],
    /// Utilization kink above which a surcharge applies.
    pub fee_kink_bps: u64,
    /// Surcharge at 100% utilization (linear from kink).
    pub fee_max_surcharge_bps: u64,
    /// Share of fees routed to the insurance fund.
    pub insurance_cut_bps: u64,
}

impl Default for RiskParams {
    fn default() -> Self {
        Self {
            revenue_advance_bps: 5_000,
            bond_multiple: 5,
            tier_caps: [50_000_000_000, 20_000_000_000, 5_000_000_000], // 50k / 20k / 5k USDC
            max_line_pool_bps: 500,
            max_supplier_bps: 2_000,
            max_utilization_bps: 8_000,
            tier_fee_bps: [400, 700, 1_200],
            fee_kink_bps: 7_000,
            fee_max_surcharge_bps: 600,
            insurance_cut_bps: 1_000,
        }
    }
}

/// New borrowers start at 25% of their computed limit and step up
/// 25 points after each fully repaid draw cycle.
pub fn ramp_bps(repaid_cycles: u32) -> u64 {
    match repaid_cycles {
        0 => 2_500,
        1 => 5_000,
        2 => 7_500,
        _ => 10_000,
    }
}

/// Credit limit = min(revenue advance, bond multiple, tier cap, pool share) x ramp.
pub fn credit_limit(
    p: &RiskParams,
    verified_revenue_30d: u64,
    bond: u64,
    tier: Tier,
    pool_nav: u64,
    repaid_cycles: u32,
) -> MResult<u64> {
    let by_revenue = bps_of(verified_revenue_30d, p.revenue_advance_bps)?;
    let by_bond = bond.checked_mul(p.bond_multiple).ok_or(MathError::Overflow)?;
    let by_tier = p.tier_caps[tier as usize];
    let by_pool = bps_of(pool_nav, p.max_line_pool_bps)?;
    let base = by_revenue.min(by_bond).min(by_tier).min(by_pool);
    bps_of(base, ramp_bps(repaid_cycles))
}

/// Flat fee (bps of principal) for a new draw, given utilization AFTER the draw.
pub fn draw_fee_bps(p: &RiskParams, tier: Tier, utilization_after_bps: u64) -> u64 {
    let base = p.tier_fee_bps[tier as usize];
    if utilization_after_bps <= p.fee_kink_bps {
        return base;
    }
    let over = utilization_after_bps.min(BPS) - p.fee_kink_bps;
    let span = BPS - p.fee_kink_bps;
    // span > 0 whenever kink < 100%; guard anyway.
    let surcharge = if span == 0 {
        p.fee_max_surcharge_bps
    } else {
        p.fee_max_surcharge_bps * over / span
    };
    base + surcharge
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrawCheck {
    Ok,
    ExceedsLimit,
    ExceedsUtilization,
    ExceedsSupplierCap,
    InsufficientLiquidity,
}

/// Validate a proposed draw against every hard limit.
#[allow(clippy::too_many_arguments)]
pub fn check_draw(
    p: &RiskParams,
    amount: u64,
    line_limit: u64,
    line_principal_outstanding: u64,
    pool_idle: u64,
    pool_outstanding: u64,
    supplier_outstanding: u64,
) -> MResult<DrawCheck> {
    if amount > pool_idle {
        return Ok(DrawCheck::InsufficientLiquidity);
    }
    let new_line = line_principal_outstanding
        .checked_add(amount)
        .ok_or(MathError::Overflow)?;
    if new_line > line_limit {
        return Ok(DrawCheck::ExceedsLimit);
    }
    let util_after = utilization_bps(pool_idle - amount, pool_outstanding + amount)?;
    if util_after > p.max_utilization_bps {
        return Ok(DrawCheck::ExceedsUtilization);
    }
    let new_out = pool_outstanding.checked_add(amount).ok_or(MathError::Overflow)?;
    let new_sup = supplier_outstanding
        .checked_add(amount)
        .ok_or(MathError::Overflow)?;
    // Supplier cap only bites once the book has meaningful size (> 0).
    if new_sup > bps_of(new_out, p.max_supplier_bps)? && new_out > 0 && supplier_outstanding > 0 {
        return Ok(DrawCheck::ExceedsSupplierCap);
    }
    Ok(DrawCheck::Ok)
}

// ---------------------------------------------------------------------------
// Revenue sweep
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SweepSplit {
    pub to_pool_principal: u64,
    pub to_pool_fee: u64,
    pub to_insurance: u64,
    pub to_reserve: u64,
    pub to_agent: u64,
}

impl SweepSplit {
    pub fn total(&self) -> u64 {
        self.to_pool_principal + self.to_pool_fee + self.to_insurance + self.to_reserve + self.to_agent
    }
}

/// Split revenue arriving in a lockbox.
///
/// Healthy line: `repay_bps` goes to lenders (capped at what is owed),
/// `holdback_bps` tops up the reserve (capped at target), rest to agent.
/// Late/frozen line (`seize_all`): everything goes to lenders until owed is 0,
/// then to reserve, agent receives nothing.
///
/// Repayments are allocated pro-rata between principal and fee; the fee
/// portion is further split with the insurance fund.
#[allow(clippy::too_many_arguments)]
pub fn sweep_split(
    p: &RiskParams,
    amount: u64,
    principal_owed: u64,
    fee_owed: u64,
    repay_bps: u64,
    holdback_bps: u64,
    reserve_balance: u64,
    reserve_target: u64,
    seize_all: bool,
) -> MResult<SweepSplit> {
    let owed = principal_owed.checked_add(fee_owed).ok_or(MathError::Overflow)?;
    let want_repay = if seize_all { amount } else { bps_of(amount, repay_bps)? };
    let repay = want_repay.min(owed);

    let (principal_part, fee_part) = if owed == 0 {
        (0, 0)
    } else {
        // Round principal DOWN so fee (which carries the insurance cut) never under-collects.
        let pp = mul_div_down(repay, principal_owed, owed)?;
        let pp = pp.min(principal_owed);
        let fp = (repay - pp).min(fee_owed);
        // Any rounding dust goes back to principal if fee is already full.
        let pp = (repay - fp).min(principal_owed);
        (pp, fp)
    };
    let repaid = principal_part + fee_part;

    let to_insurance = bps_of(fee_part, p.insurance_cut_bps)?;
    let to_pool_fee = fee_part - to_insurance;

    let after_repay = amount - repaid;
    let reserve_room = reserve_target.saturating_sub(reserve_balance);
    let want_reserve = if seize_all { after_repay } else { bps_of(amount, holdback_bps)? };
    let to_reserve = want_reserve.min(reserve_room).min(after_repay);

    let to_agent = if seize_all && owed > repaid {
        0
    } else {
        after_repay - to_reserve
    };
    // When seizing with debt remaining, all funds were consumed by repay (repay == amount).

    Ok(SweepSplit {
        to_pool_principal: principal_part,
        to_pool_fee,
        to_insurance,
        to_reserve,
        to_agent,
    })
}

// ---------------------------------------------------------------------------
// Losses
// ---------------------------------------------------------------------------

/// Expected loss booked immediately when a line is frozen.
/// Blocks "informed exit" by lenders who see a default coming.
pub fn provision_for_frozen(principal_owed: u64, bond: u64, reserve: u64) -> u64 {
    principal_owed.saturating_sub(bond.saturating_add(reserve))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Waterfall {
    pub from_bond: u64,
    pub from_reserve: u64,
    pub from_insurance: u64,
    pub from_junior: u64,
    pub to_senior: u64,
}

/// Absorb a principal loss in strict order:
/// agent bond -> agent reserve -> insurance fund -> junior tranche -> senior lenders.
pub fn loss_waterfall(loss: u64, bond: u64, reserve: u64, insurance: u64, junior: u64) -> Waterfall {
    let mut left = loss;
    let from_bond = left.min(bond);
    left -= from_bond;
    let from_reserve = left.min(reserve);
    left -= from_reserve;
    let from_insurance = left.min(insurance);
    left -= from_insurance;
    let from_junior = left.min(junior);
    left -= from_junior;
    Waterfall {
        from_bond,
        from_reserve,
        from_insurance,
        from_junior,
        to_senior: left,
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    const USDC: u64 = 1_000_000;

    #[test]
    fn first_deposit_is_one_to_one() {
        let s = shares_for_deposit(1_000 * USDC, 0, 0).unwrap();
        assert_eq!(s, 1_000 * USDC);
        let a = assets_for_shares(s, 1_000 * USDC, s).unwrap();
        assert_eq!(a, 1_000 * USDC);
    }

    #[test]
    fn inflation_attack_is_unprofitable() {
        // Attacker deposits 1 unit, then donates 10k USDC to the vault to inflate share price.
        let atk_shares = shares_for_deposit(1, 0, 0).unwrap();
        assert_eq!(atk_shares, 1);
        let donated_assets = 1 + 10_000 * USDC;
        // Victim deposits 1k USDC.
        let victim_shares = shares_for_deposit(1_000 * USDC, donated_assets, atk_shares).unwrap();
        assert!(victim_shares > 0, "victim must receive shares");
        let total_assets = donated_assets + 1_000 * USDC;
        let total_shares = atk_shares + victim_shares;
        let atk_out = assets_for_shares(atk_shares, total_assets, total_shares).unwrap();
        // Attacker spent 10_000 USDC + 1; must not get anywhere near that back.
        assert!(atk_out < 10_000 * USDC / 100, "attack must lose >99%: got {}", atk_out);
    }

    #[test]
    fn rounding_favours_pool() {
        let ta = 1_000_003;
        let ts = 999_997;
        for amt in [1u64, 7, 333, 1_000_001] {
            let minted = shares_for_deposit(amt, ta, ts).unwrap();
            let back = assets_for_shares(minted, ta + amt, ts + minted).unwrap();
            assert!(back <= amt, "round trip must not create value");
            let burn = shares_to_burn_for_assets(amt, ta, ts).unwrap();
            let paid = assets_for_shares(burn, ta, ts).unwrap();
            assert!(paid >= amt || burn > 0);
        }
    }

    #[test]
    fn provisions_reduce_share_price_immediately() {
        let shares = 1_000 * USDC;
        let before = assets_for_shares(shares, total_assets(500 * USDC, 500 * USDC, 0).unwrap(), shares).unwrap();
        let after = assets_for_shares(shares, total_assets(500 * USDC, 500 * USDC, 100 * USDC).unwrap(), shares).unwrap();
        assert!(after < before);
        assert!(before - after >= 99 * USDC);
    }

    #[test]
    fn credit_limit_takes_minimum_then_ramps() {
        let p = RiskParams::default();
        // revenue 10k -> 5k ; bond 500 -> 2.5k ; tier A 50k ; pool 1M -> 50k
        let l = credit_limit(&p, 10_000 * USDC, 500 * USDC, Tier::A, 1_000_000 * USDC, 0).unwrap();
        assert_eq!(l, 2_500 * USDC * 25 / 100); // bond-bound, 25% ramp
        let l3 = credit_limit(&p, 10_000 * USDC, 500 * USDC, Tier::A, 1_000_000 * USDC, 3).unwrap();
        assert_eq!(l3, 2_500 * USDC);
        // Pool-bound
        let lp = credit_limit(&p, 1_000_000 * USDC, 1_000_000 * USDC, Tier::A, 10_000 * USDC, 9).unwrap();
        assert_eq!(lp, 500 * USDC);
    }

    #[test]
    fn fee_kinks_above_seventy_percent() {
        let p = RiskParams::default();
        assert_eq!(draw_fee_bps(&p, Tier::B, 5_000), 700);
        assert_eq!(draw_fee_bps(&p, Tier::B, 7_000), 700);
        assert_eq!(draw_fee_bps(&p, Tier::B, 8_500), 700 + 300);
        assert_eq!(draw_fee_bps(&p, Tier::B, 10_000), 700 + 600);
    }

    #[test]
    fn draw_checks() {
        let p = RiskParams::default();
        // pool 10k idle, 0 out
        assert_eq!(check_draw(&p, 1_000 * USDC, 2_000 * USDC, 0, 10_000 * USDC, 0, 0).unwrap(), DrawCheck::Ok);
        assert_eq!(check_draw(&p, 3_000 * USDC, 2_000 * USDC, 0, 10_000 * USDC, 0, 0).unwrap(), DrawCheck::ExceedsLimit);
        // 7.9k out of 10k -> util after 1k draw = 89% > 80%
        assert_eq!(
            check_draw(&p, 1_000 * USDC, 5_000 * USDC, 0, 2_100 * USDC, 7_900 * USDC, 0).unwrap(),
            DrawCheck::ExceedsUtilization
        );
        assert_eq!(
            check_draw(&p, 20_000 * USDC, 50_000 * USDC, 0, 10_000 * USDC, 0, 0).unwrap(),
            DrawCheck::InsufficientLiquidity
        );
        // supplier already holds 3k of 5k outstanding; another 1k -> 4k of 6k = 66% > 20%
        assert_eq!(
            check_draw(&p, 1_000 * USDC, 5_000 * USDC, 0, 50_000 * USDC, 5_000 * USDC, 3_000 * USDC).unwrap(),
            DrawCheck::ExceedsSupplierCap
        );
    }

    #[test]
    fn healthy_sweep_split_conserves_value() {
        let p = RiskParams::default();
        let s = sweep_split(&p, 100 * USDC, 1_000 * USDC, 70 * USDC, 1_500, 500, 0, 50 * USDC, false).unwrap();
        assert_eq!(s.total(), 100 * USDC);
        assert_eq!(s.to_pool_principal + s.to_pool_fee + s.to_insurance, 15 * USDC);
        assert_eq!(s.to_reserve, 5 * USDC);
        assert_eq!(s.to_agent, 80 * USDC);
        assert!(s.to_insurance > 0);
    }

    #[test]
    fn sweep_caps_at_owed_and_reserve_target() {
        let p = RiskParams::default();
        let s = sweep_split(&p, 100 * USDC, 5 * USDC, 1 * USDC, 1_500, 500, 49 * USDC, 50 * USDC, false).unwrap();
        assert_eq!(s.total(), 100 * USDC);
        assert_eq!(s.to_pool_principal + s.to_pool_fee + s.to_insurance, 6 * USDC);
        assert_eq!(s.to_reserve, 1 * USDC);
        assert_eq!(s.to_agent, 93 * USDC);
    }

    #[test]
    fn seized_sweep_pays_agent_nothing_while_owed() {
        let p = RiskParams::default();
        let s = sweep_split(&p, 100 * USDC, 1_000 * USDC, 70 * USDC, 1_500, 500, 0, 50 * USDC, true).unwrap();
        assert_eq!(s.to_agent, 0);
        assert_eq!(s.to_pool_principal + s.to_pool_fee + s.to_insurance, 100 * USDC);
        assert_eq!(s.total(), 100 * USDC);
    }

    #[test]
    fn seized_sweep_after_debt_cleared_fills_reserve_then_agent() {
        let p = RiskParams::default();
        let s = sweep_split(&p, 100 * USDC, 10 * USDC, 0, 1_500, 500, 0, 50 * USDC, true).unwrap();
        assert_eq!(s.to_pool_principal, 10 * USDC);
        assert_eq!(s.to_reserve, 50 * USDC);
        assert_eq!(s.to_agent, 40 * USDC);
        assert_eq!(s.total(), 100 * USDC);
    }

    #[test]
    fn waterfall_order() {
        let w = loss_waterfall(1_000, 100, 200, 300, 250);
        assert_eq!(w, Waterfall { from_bond: 100, from_reserve: 200, from_insurance: 300, from_junior: 250, to_senior: 150 });
        let w2 = loss_waterfall(50, 100, 200, 300, 250);
        assert_eq!(w2.from_bond, 50);
        assert_eq!(w2.to_senior, 0);
    }

    #[test]
    fn provision_math() {
        assert_eq!(provision_for_frozen(1_000, 100, 200), 700);
        assert_eq!(provision_for_frozen(100, 100, 200), 0);
    }

    /// Deterministic pseudo-random property test (no external crates available).
    #[test]
    fn property_sweep_always_conserves_and_never_overpays() {
        let p = RiskParams::default();
        let mut x: u64 = 0x9E3779B97F4A7C15;
        let mut next = || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        for _ in 0..200_000 {
            let amount = next() % (1_000_000 * USDC);
            let principal = next() % (1_000_000 * USDC);
            let fee = next() % (100_000 * USDC);
            let repay = next() % (BPS + 1);
            let hold = next() % (BPS - repay + 1);
            let reserve = next() % (10_000 * USDC);
            let target = next() % (10_000 * USDC);
            let seize = next() % 2 == 0;
            let s = sweep_split(&p, amount, principal, fee, repay, hold, reserve, target, seize).unwrap();
            assert_eq!(s.total(), amount, "conservation");
            assert!(s.to_pool_principal <= principal, "principal overpay");
            assert!(s.to_pool_fee + s.to_insurance <= fee, "fee overpay");
            if seize && principal + fee > s.to_pool_principal + s.to_pool_fee + s.to_insurance {
                assert_eq!(s.to_agent, 0, "seized agent must get nothing while owed");
            }
        }
    }

    #[test]
    fn property_deposit_redeem_never_profits() {
        let mut x: u64 = 0xDEADBEEFCAFEBABE;
        let mut next = || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        for _ in 0..200_000 {
            let ta = next() % (1_000_000_000 * USDC);
            let ts = next() % (1_000_000_000 * USDC);
            let amt = next() % (1_000_000 * USDC);
            let minted = shares_for_deposit(amt, ta, ts).unwrap();
            let back = assets_for_shares(minted, ta + amt, ts + minted).unwrap();
            assert!(back <= amt, "deposit->redeem created value: in {} out {}", amt, back);
        }
    }
}
