//! # Runway
//!
//! Purpose-bound, revenue-repaid credit for AI agents on Solana.
//!
//! - Lenders deposit USDC into a pool and receive share tokens.
//! - An agent with verifiable x402 revenue gets a credit line, scored off-chain
//!   and verified on-chain via an Ed25519 signature.
//! - Borrowed funds never reach the agent: draws go into escrow payable only to
//!   approved suppliers (compute, inference, data).
//! - The agent's x402 `payTo` is the credit-line PDA; revenue lands in a lockbox
//!   and a permissionless `sweep` repays lenders first.
//! - Late/frozen lines are seized; defaults run a strict loss waterfall.
//!
//! See SECURITY.md for the full threat model.

use anchor_lang::prelude::*;

pub mod errors;
pub mod events;
pub mod instructions;
pub mod state;
pub mod utils;

pub use instructions::*;
pub use state::Params;

// Replace with your deployed key: run `anchor keys sync` after `anchor build`.
declare_id!("HNA9Mk7mToStntC48guzGfgSape91NYrcKDHniqU9Gk4");

#[program]
pub mod runway {
    use super::*;

    // ---------------------------------------------------------------- admin
    pub fn initialize(ctx: Context<Initialize>, args: InitArgs) -> Result<()> {
        admin::handle_initialize(ctx, args)
    }
    pub fn propose_params(ctx: Context<ProposeParams>, params: Params) -> Result<()> {
        admin::handle_propose_params(ctx, params)
    }
    pub fn apply_params(ctx: Context<ApplyParams>) -> Result<()> {
        admin::handle_apply_params(ctx)
    }
    pub fn cancel_params(ctx: Context<CancelParams>) -> Result<()> {
        admin::handle_cancel_params(ctx)
    }
    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        admin::handle_set_paused(ctx, paused)
    }
    pub fn set_roles(ctx: Context<SetRoles>, guardian: Pubkey, scorer: Pubkey, watchdog: Pubkey) -> Result<()> {
        admin::handle_set_roles(ctx, guardian, scorer, watchdog)
    }
    pub fn register_supplier(ctx: Context<RegisterSupplier>, name: String) -> Result<()> {
        admin::handle_register_supplier(ctx, name)
    }
    pub fn set_supplier_approved(ctx: Context<SetSupplierApproved>, approved: bool) -> Result<()> {
        admin::handle_set_supplier_approved(ctx, approved)
    }

    // ---------------------------------------------------------------- lenders
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        lender::handle_deposit(ctx, amount)
    }
    pub fn request_withdraw(ctx: Context<RequestWithdraw>, shares: u64) -> Result<()> {
        lender::handle_request_withdraw(ctx, shares)
    }
    pub fn claim_withdraw(ctx: Context<ClaimWithdraw>) -> Result<()> {
        lender::handle_claim_withdraw(ctx)
    }

    // ---------------------------------------------------------------- credit
    pub fn open_line(ctx: Context<OpenLine>, bond: u64) -> Result<()> {
        credit::handle_open_line(ctx, bond)
    }
    pub fn refresh_score(ctx: Context<RefreshScore>) -> Result<()> {
        credit::handle_refresh_score(ctx)
    }
    pub fn close_line(ctx: Context<CloseLine>) -> Result<()> {
        credit::handle_close_line(ctx)
    }

    // ---------------------------------------------------------------- draws
    pub fn draw(ctx: Context<DrawCredit>, amount: u64) -> Result<()> {
        draw::handle_draw(ctx, amount)
    }
    pub fn settle_draw(ctx: Context<SettleDraw>, cumulative: u64) -> Result<()> {
        draw::handle_settle_draw(ctx, cumulative)
    }
    pub fn close_draw(ctx: Context<CloseDraw>) -> Result<()> {
        draw::handle_close_draw(ctx)
    }

    // ---------------------------------------------------------------- risk
    pub fn sweep(ctx: Context<Sweep>) -> Result<()> {
        risk::handle_sweep(ctx)
    }
    pub fn mark_late(ctx: Context<MarkLate>) -> Result<()> {
        risk::handle_mark_late(ctx)
    }
    pub fn freeze(ctx: Context<Freeze>, reason: u16) -> Result<()> {
        risk::handle_freeze(ctx, reason)
    }
    pub fn unfreeze(ctx: Context<Unfreeze>) -> Result<()> {
        risk::handle_unfreeze(ctx)
    }
    pub fn default_line(ctx: Context<DefaultLine>) -> Result<()> {
        risk::handle_default(ctx)
    }
}
