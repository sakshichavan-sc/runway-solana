//! Purpose-bound draws.
//!
//! Borrowed USDC never reaches the agent. A draw moves funds from the pool
//! vault into an escrow that can ONLY pay the approved supplier's registered
//! payout account. The agent meters usage off-chain (signed cumulative
//! vouchers, as in Solana payment channels) and settlement requires BOTH the
//! agent and the supplier to sign. Unused funds return to the pool, not the agent.
//!
//! Integration note: if the Solana Foundation payment-channel program accepts
//! a PDA payer, `draw` can instead CPI into it with the pool PDA as payer;
//! this escrow is the drop-in fallback with identical economics.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};
use runway_math::DrawCheck;

use crate::errors::RunwayError;
use crate::events::*;
use crate::state::*;
use crate::utils::*;

// ---------------------------------------------------------------- draw

#[derive(Accounts)]
pub struct DrawCredit<'info> {
    #[account(mut)]
    pub agent: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut, seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump,
        has_one = vault, has_one = usdc_mint
    )]
    pub pool: Box<Account<'info, Pool>>,
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut, seeds = [LINE_SEED, pool.key().as_ref(), agent.key().as_ref()], bump = line.bump,
        has_one = agent, has_one = pool
    )]
    pub line: Box<Account<'info, CreditLine>>,
    #[account(
        mut, seeds = [SUPPLIER_SEED, pool.key().as_ref(), supplier.authority.as_ref()], bump = supplier.bump,
        constraint = supplier.pool == pool.key()
    )]
    pub supplier: Box<Account<'info, Supplier>>,
    #[account(
        init, payer = agent, space = 8 + Draw::INIT_SPACE,
        seeds = [DRAW_SEED, line.key().as_ref(), &line.draw_count.to_le_bytes()], bump
    )]
    pub draw: Box<Account<'info, Draw>>,
    #[account(
        init, payer = agent,
        seeds = [ESCROW_SEED, draw.key().as_ref()], bump,
        token::mint = usdc_mint, token::authority = pool, token::token_program = token_program
    )]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

pub fn handle_draw(ctx: Context<DrawCredit>, amount: u64) -> Result<()> {
    let config = &ctx.accounts.config;
    require!(!config.paused, RunwayError::Paused);
    require!(amount > 0, RunwayError::ZeroAmount);
    require!(ctx.accounts.line.status == LineStatus::Active, RunwayError::LineNotActive);
    require!(ctx.accounts.supplier.approved, RunwayError::SupplierNotApproved);

    let risk = config.params.risk();
    let pool = &ctx.accounts.pool;
    let line = &ctx.accounts.line;
    let tier = runway_math::Tier::from_u8(line.tier).ok_or(error!(RunwayError::InvalidTier))?;

    match math(runway_math::check_draw(
        &risk,
        amount,
        line.limit,
        line.principal_owed,
        pool.idle,
        pool.outstanding_principal,
        ctx.accounts.supplier.outstanding,
    ))? {
        DrawCheck::Ok => {}
        DrawCheck::ExceedsLimit => return err!(RunwayError::ExceedsLimit),
        DrawCheck::ExceedsUtilization => return err!(RunwayError::ExceedsUtilization),
        DrawCheck::ExceedsSupplierCap => return err!(RunwayError::ExceedsSupplierCap),
        DrawCheck::InsufficientLiquidity => return err!(RunwayError::InsufficientLiquidity),
    }

    let util_after = math(runway_math::utilization_bps(pool.idle - amount, pool.outstanding_principal + amount))?;
    let fee_bps = runway_math::draw_fee_bps(&risk, tier, util_after);
    let fee = math(runway_math::bps_of(amount, fee_bps))?;

    let config_key = config.key();
    let seeds: &[&[u8]] = &[POOL_SEED, config_key.as_ref(), &[pool.bump]];
    transfer(
        &ctx.accounts.token_program,
        &ctx.accounts.vault,
        &ctx.accounts.escrow,
        &ctx.accounts.pool.to_account_info(),
        &ctx.accounts.usdc_mint,
        amount,
        &[seeds],
    )?;

    let now = now_slot()?;
    let pool = &mut ctx.accounts.pool;
    pool.idle -= amount;
    pool.outstanding_principal = pool.outstanding_principal.checked_add(amount).ok_or(error!(RunwayError::MathOverflow))?;

    let supplier = &mut ctx.accounts.supplier;
    supplier.outstanding = supplier.outstanding.checked_add(amount).ok_or(error!(RunwayError::MathOverflow))?;

    let line = &mut ctx.accounts.line;
    if line.owed() == 0 {
        // New repayment cycle starts with the first draw.
        line.due_slot = now.checked_add(config.params.term_slots).ok_or(error!(RunwayError::MathOverflow))?;
    }
    let index = line.draw_count;
    line.principal_owed += amount;
    line.fee_owed += fee;
    line.total_drawn += amount;
    line.draw_count += 1;
    line.open_draws += 1;

    let d = &mut ctx.accounts.draw;
    d.line = line.key();
    d.supplier = supplier.key();
    d.escrow = ctx.accounts.escrow.key();
    d.index = index;
    d.amount = amount;
    d.settled = 0;
    d.fee_bps = fee_bps;
    d.expiry_slot = now.checked_add(config.params.draw_ttl_slots).ok_or(error!(RunwayError::MathOverflow))?;
    d.closed = false;
    d.bump = ctx.bumps.draw;
    d.escrow_bump = ctx.bumps.escrow;

    emit!(Drawn {
        line: line.key(),
        draw: d.key(),
        supplier: supplier.key(),
        amount,
        fee,
        fee_bps,
        due_slot: line.due_slot,
    });
    Ok(())
}

// ---------------------------------------------------------------- settle

#[derive(Accounts)]
pub struct SettleDraw<'info> {
    /// Agent co-signs: authorizes the cumulative amount consumed.
    pub agent: Signer<'info>,
    /// Supplier co-signs: confirms delivery up to the cumulative amount.
    pub supplier_authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump, has_one = usdc_mint)]
    pub pool: Box<Account<'info, Pool>>,
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        seeds = [LINE_SEED, pool.key().as_ref(), agent.key().as_ref()], bump = line.bump,
        has_one = agent, has_one = pool
    )]
    pub line: Box<Account<'info, CreditLine>>,
    #[account(
        mut, seeds = [SUPPLIER_SEED, pool.key().as_ref(), supplier_authority.key().as_ref()], bump = supplier.bump,
        constraint = supplier.authority == supplier_authority.key() @ RunwayError::Unauthorized,
        constraint = supplier.payout == supplier_payout.key() @ RunwayError::SupplierPayoutMismatch
    )]
    pub supplier: Box<Account<'info, Supplier>>,
    #[account(mut, token::mint = usdc_mint)]
    pub supplier_payout: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut, seeds = [DRAW_SEED, line.key().as_ref(), &draw.index.to_le_bytes()], bump = draw.bump,
        has_one = line, has_one = supplier, has_one = escrow
    )]
    pub draw: Box<Account<'info, Draw>>,
    #[account(mut)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handle_settle_draw(ctx: Context<SettleDraw>, cumulative: u64) -> Result<()> {
    let d = &ctx.accounts.draw;
    require!(!d.closed, RunwayError::DrawClosed);
    require!(cumulative > d.settled && cumulative <= d.amount, RunwayError::BadSettlement);
    let delta = cumulative - d.settled;

    let config_key = ctx.accounts.config.key();
    let seeds: &[&[u8]] = &[POOL_SEED, config_key.as_ref(), &[ctx.accounts.pool.bump]];
    transfer(
        &ctx.accounts.token_program,
        &ctx.accounts.escrow,
        &ctx.accounts.supplier_payout,
        &ctx.accounts.pool.to_account_info(),
        &ctx.accounts.usdc_mint,
        delta,
        &[seeds],
    )?;

    // Funds now consumed by the agent: risk moves from supplier escrow to the agent's line.
    let s = &mut ctx.accounts.supplier;
    s.outstanding = s.outstanding.saturating_sub(delta);
    let d = &mut ctx.accounts.draw;
    d.settled = cumulative;
    emit!(Settled { draw: d.key(), supplier: s.key(), delta, cumulative });
    Ok(())
}

// ---------------------------------------------------------------- close draw

#[derive(Accounts)]
pub struct CloseDraw<'info> {
    /// Agent any time; anyone after `expiry_slot`.
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut, seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump,
        has_one = vault, has_one = usdc_mint
    )]
    pub pool: Box<Account<'info, Pool>>,
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds = [LINE_SEED, pool.key().as_ref(), line.agent.as_ref()], bump = line.bump, has_one = pool)]
    pub line: Box<Account<'info, CreditLine>>,
    #[account(mut, constraint = supplier.key() == draw.supplier)]
    pub supplier: Box<Account<'info, Supplier>>,
    #[account(
        mut, seeds = [DRAW_SEED, line.key().as_ref(), &draw.index.to_le_bytes()], bump = draw.bump,
        has_one = line, has_one = escrow
    )]
    pub draw: Box<Account<'info, Draw>>,
    #[account(mut)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    /// Receives any overpayment (see handler).
    #[account(
        mut, token::mint = usdc_mint,
        constraint = agent_usdc.owner == line.agent @ RunwayError::OwnerMismatch
    )]
    pub agent_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handle_close_draw(ctx: Context<CloseDraw>) -> Result<()> {
    let d = &ctx.accounts.draw;
    require!(!d.closed, RunwayError::DrawClosed);
    let is_agent = ctx.accounts.caller.key() == ctx.accounts.line.agent;
    require!(is_agent || now_slot()? > d.expiry_slot, RunwayError::DrawNotExpired);

    let unused = d.amount - d.settled;
    let fee_refund = math(runway_math::bps_of(unused, d.fee_bps))?;
    // Revenue sweeps may already have repaid principal that was still in escrow.
    // Only the still-owed part returns to lenders; the excess is the agent's
    // overpayment and goes back to the agent (found by the off-chain fuzzer).
    let to_pool = unused.min(ctx.accounts.line.principal_owed);
    let to_agent = unused - to_pool;

    let config_key = ctx.accounts.config.key();
    let seeds: &[&[u8]] = &[POOL_SEED, config_key.as_ref(), &[ctx.accounts.pool.bump]];
    let pool_ai = ctx.accounts.pool.to_account_info();
    transfer(&ctx.accounts.token_program, &ctx.accounts.escrow, &ctx.accounts.vault, &pool_ai, &ctx.accounts.usdc_mint, to_pool, &[seeds])?;
    transfer(&ctx.accounts.token_program, &ctx.accounts.escrow, &ctx.accounts.agent_usdc, &pool_ai, &ctx.accounts.usdc_mint, to_agent, &[seeds])?;

    let pool = &mut ctx.accounts.pool;
    pool.idle = pool.idle.checked_add(to_pool).ok_or(error!(RunwayError::MathOverflow))?;
    pool.outstanding_principal = pool.outstanding_principal.saturating_sub(to_pool);

    let line = &mut ctx.accounts.line;
    line.principal_owed -= to_pool;
    line.fee_owed = line.fee_owed.saturating_sub(fee_refund);
    line.open_draws = line.open_draws.saturating_sub(1);
    if line.owed() == 0 {
        line.due_slot = 0;
    }
    crate::instructions::risk::rebook_provision(pool, line);

    let s = &mut ctx.accounts.supplier;
    s.outstanding = s.outstanding.saturating_sub(unused);

    let d = &mut ctx.accounts.draw;
    d.closed = true;
    emit!(DrawClosed { draw: d.key(), returned: unused });
    Ok(())
}
