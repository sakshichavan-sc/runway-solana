use anchor_lang::prelude::*;
use runway_math::RiskParams;

pub const CONFIG_SEED: &[u8] = b"config";
pub const POOL_SEED: &[u8] = b"pool";
pub const VAULT_SEED: &[u8] = b"vault";
pub const INSURANCE_SEED: &[u8] = b"insurance";
pub const SHARES_SEED: &[u8] = b"shares";
pub const WITHDRAW_SEED: &[u8] = b"withdraw";
pub const SUPPLIER_SEED: &[u8] = b"supplier";
pub const LINE_SEED: &[u8] = b"line";
pub const BOND_SEED: &[u8] = b"bond";
pub const RESERVE_SEED: &[u8] = b"reserve";
pub const DRAW_SEED: &[u8] = b"draw";
pub const ESCROW_SEED: &[u8] = b"escrow";

/// On-chain mirror of `runway_math::RiskParams` plus operational params.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Debug, PartialEq, Eq)]
pub struct Params {
    // --- risk (mirrors runway_math::RiskParams) ---
    pub revenue_advance_bps: u64,
    pub bond_multiple: u64,
    pub tier_caps: [u64; 3],
    pub max_line_pool_bps: u64,
    pub max_supplier_bps: u64,
    pub max_utilization_bps: u64,
    pub tier_fee_bps: [u64; 3],
    pub fee_kink_bps: u64,
    pub fee_max_surcharge_bps: u64,
    pub insurance_cut_bps: u64,
    // --- operations ---
    /// Share of lockbox revenue routed to repayment on a healthy line.
    pub repay_bps: u64,
    /// Share of lockbox revenue held back into the agent's reserve.
    pub holdback_bps: u64,
    /// Reserve target as bps of the line's limit.
    pub reserve_target_bps: u64,
    /// Minimum bond to open a line (raw USDC units).
    pub min_bond: u64,
    /// Repayment term for a draw cycle, in slots.
    pub term_slots: u64,
    /// Grace after a line goes late before default can be triggered.
    pub grace_slots: u64,
    /// Lender withdrawal cooldown, in slots.
    pub cooldown_slots: u64,
    /// Supplier escrow lifetime; after this anyone can close a draw.
    pub draw_ttl_slots: u64,
}

impl Params {
    pub fn risk(&self) -> RiskParams {
        RiskParams {
            revenue_advance_bps: self.revenue_advance_bps,
            bond_multiple: self.bond_multiple,
            tier_caps: self.tier_caps,
            max_line_pool_bps: self.max_line_pool_bps,
            max_supplier_bps: self.max_supplier_bps,
            max_utilization_bps: self.max_utilization_bps,
            tier_fee_bps: self.tier_fee_bps,
            fee_kink_bps: self.fee_kink_bps,
            fee_max_surcharge_bps: self.fee_max_surcharge_bps,
            insurance_cut_bps: self.insurance_cut_bps,
        }
    }

    /// Sanity bounds so even a compromised admin (after timelock) cannot set
    /// values that break accounting invariants.
    pub fn is_sane(&self) -> bool {
        const B: u64 = runway_math::BPS;
        self.revenue_advance_bps <= B
            && self.bond_multiple >= 1
            && self.bond_multiple <= 20
            && self.max_line_pool_bps <= 2_000
            && self.max_supplier_bps <= B
            && self.max_utilization_bps <= 9_500
            && self.tier_fee_bps.iter().all(|f| *f <= 5_000)
            && self.fee_kink_bps < B
            && self.fee_max_surcharge_bps <= 5_000
            && self.insurance_cut_bps <= 5_000
            && self.repay_bps >= 500
            && self.repay_bps + self.holdback_bps <= B
            && self.reserve_target_bps <= B
            && self.term_slots > 0
            && self.cooldown_slots > 0
            && self.draw_ttl_slots > 0
    }
}

/// Global singleton. `admin` should be a Squads multisig vault.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    /// Can only pause / unpause and freeze lines. Cannot move funds.
    pub guardian: Pubkey,
    /// Ed25519 key of the off-chain credit scorer.
    pub scorer: Pubkey,
    /// Off-chain risk monitor. Can freeze lines (never slash).
    pub watchdog: Pubkey,
    pub usdc_mint: Pubkey,
    pub paused: bool,
    pub params: Params,
    pub pending_params: Option<Params>,
    pub pending_eta_slot: u64,
    pub timelock_slots: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub config: Pubkey,
    pub usdc_mint: Pubkey,
    pub share_mint: Pubkey,
    pub vault: Pubkey,
    pub insurance_vault: Pubkey,
    /// Lender cash available to lend or withdraw (tracked, ignores donations).
    pub idle: u64,
    /// Principal currently out (in supplier escrows or consumed by agents).
    pub outstanding_principal: u64,
    /// Expected losses booked against frozen lines.
    pub provisions: u64,
    /// Insurance fund balance (first-loss after agent bond & reserve).
    pub insurance: u64,
    /// Shares burned on withdrawal request but not yet paid out.
    pub pending_withdraw_shares: u64,
    pub total_fees_earned: u64,
    pub total_losses: u64,
    pub bump: u8,
    pub vault_bump: u8,
    pub insurance_bump: u8,
    pub share_mint_bump: u8,
}

impl Pool {
    pub fn nav(&self) -> Result<u64> {
        runway_math::total_assets(self.idle, self.outstanding_principal, self.provisions)
            .map_err(|_| error!(crate::errors::RunwayError::MathOverflow))
    }
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawRequest {
    pub pool: Pubkey,
    pub owner: Pubkey,
    pub shares: u64,
    pub unlock_slot: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Supplier {
    pub pool: Pubkey,
    pub authority: Pubkey,
    /// USDC token account that receives settlements.
    pub payout: Pubkey,
    /// Principal sitting in escrow for this supplier.
    pub outstanding: u64,
    pub approved: bool,
    #[max_len(32)]
    pub name: String,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum LineStatus {
    Active,
    Late,
    Frozen,
    Defaulted,
    Closed,
}

#[account]
#[derive(InitSpace)]
pub struct CreditLine {
    pub pool: Pubkey,
    pub agent: Pubkey,
    /// Lockbox = ATA(credit_line PDA, USDC). Agent's x402 `payTo` = this PDA.
    pub lockbox: Pubkey,
    pub bond_vault: Pubkey,
    pub reserve_vault: Pubkey,
    pub status: LineStatus,
    pub tier: u8,
    pub verified_revenue_30d: u64,
    pub risk_flags: u16,
    pub limit: u64,
    pub bond: u64,
    pub reserve: u64,
    pub principal_owed: u64,
    pub fee_owed: u64,
    /// Provision currently booked in the pool for this line.
    pub provision: u64,
    pub due_slot: u64,
    pub repaid_cycles: u32,
    pub draw_count: u64,
    pub open_draws: u32,
    pub last_score_nonce: u64,
    pub total_drawn: u64,
    pub total_repaid: u64,
    /// Principal written off at default; later lockbox revenue recovers it.
    pub written_off: u64,
    pub opened_slot: u64,
    pub bump: u8,
    pub bond_bump: u8,
    pub reserve_bump: u8,
}

impl CreditLine {
    pub fn owed(&self) -> u64 {
        self.principal_owed.saturating_add(self.fee_owed)
    }
}

#[account]
#[derive(InitSpace)]
pub struct Draw {
    pub line: Pubkey,
    pub supplier: Pubkey,
    pub escrow: Pubkey,
    pub index: u64,
    pub amount: u64,
    pub settled: u64,
    pub fee_bps: u64,
    pub expiry_slot: u64,
    pub closed: bool,
    pub bump: u8,
    pub escrow_bump: u8,
}

/// Fixed-layout score message signed by the off-chain scorer (139 bytes).
/// Layout (little-endian):
///   [0..16)    domain  = b"RUNWAY_SCORE_V1\0"
///   [16..48)   program id
///   [48..80)   pool
///   [80..112)  agent
///   [112]      tier (0=A,1=B,2=C)
///   [113..121) verified_revenue_30d (u64)
///   [121..129) nonce (u64)
///   [129..137) expiry_slot (u64)
///   [137..139) risk_flags (u16)
pub struct ScorePayload {
    pub program: Pubkey,
    pub pool: Pubkey,
    pub agent: Pubkey,
    pub tier: u8,
    pub verified_revenue_30d: u64,
    pub nonce: u64,
    pub expiry_slot: u64,
    pub risk_flags: u16,
}

pub const SCORE_DOMAIN: &[u8; 16] = b"RUNWAY_SCORE_V1\0";
pub const SCORE_LEN: usize = 139;

impl ScorePayload {
    pub fn parse(b: &[u8]) -> Option<Self> {
        if b.len() != SCORE_LEN || &b[0..16] != SCORE_DOMAIN {
            return None;
        }
        let pk = |o: usize| Pubkey::new_from_array(b[o..o + 32].try_into().unwrap());
        let u64_at = |o: usize| u64::from_le_bytes(b[o..o + 8].try_into().unwrap());
        Some(Self {
            program: pk(16),
            pool: pk(48),
            agent: pk(80),
            tier: b[112],
            verified_revenue_30d: u64_at(113),
            nonce: u64_at(121),
            expiry_slot: u64_at(129),
            risk_flags: u16::from_le_bytes([b[137], b[138]]),
        })
    }
}

/// Risk flag bits set by the scorer. Any HARD flag blocks a line.
pub mod flags {
    pub const WASH_TRADING: u16 = 1 << 0;
    pub const SHARED_FUNDER: u16 = 1 << 1;
    pub const PAYER_CONCENTRATION: u16 = 1 << 2;
    pub const YOUNG_PAYERS: u16 = 1 << 3;
    pub const VOLATILE_REVENUE: u16 = 1 << 4;
    pub const PRIOR_DEFAULT: u16 = 1 << 5;
    pub const HARD: u16 = WASH_TRADING | PRIOR_DEFAULT;
}
