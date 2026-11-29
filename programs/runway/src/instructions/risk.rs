//! Revenue sweep and the credit-risk lifecycle:
//! Active -> (mark_late) Late -> (default_line) Defaulted
//! Active|Late -> (freeze) Frozen -> (unfreeze) Active|Late, or -> Defaulted
//!
//! Enforcement is driven by on-chain facts (slots, balances). The off-chain
//! watchdog may only FREEZE (stop new draws + book a provision); it can never
//! slash or move funds.

use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::errors::RunwayError;
use crate::events::*;
use crate::state::*;
use crate::utils::*;

/// Re-book the pool provision for a frozen line after its owed amount changes.
pub fn rebook_provision(pool: &mut Pool, line: &mut CreditLine) {
    let target = if line.status == LineStatus::Frozen {
        runway_math::provision_for_frozen(line.principal_owed, line.bond, line.reserve)
    } else {
        0
    };
    pool.provisions = pool.provisions.saturating_sub(line.provision).saturating_add(target);
    line.provision = target;
}

// ---------------------------------------------------------------- sweep

#[derive(Accounts)]
pub struct Sweep<'info> {
    /// Permissionless crank. Deterministic outcome; nothing to front-run.
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut, seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump,
        has_one = vault, has_one = insurance_vault, has_one = usdc_mint
    )]
    pub pool: Box<Account<'info, Pool>>,
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub insurance_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut, seeds = [LINE_SEED, pool.key().as_ref(), line.agent.as_ref()], bump = line.bump,
        has_one = pool, has_one = lockbox, has_one = reserve_vault
    )]
    pub line: Box<Account<'info, CreditLine>>,
    #[account(mut)]
    pub lockbox: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut, token::mint = usdc_mint,
        constraint = agent_usdc.owner == line.agent @ RunwayError::OwnerMismatch
    )]
    pub agent_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handle_sweep(ctx: Context<Sweep>) -> Result<()> {
    let amount = ctx.accounts.lockbox.amount;
    require!(amount > 0, RunwayError::NothingToSweep);

    let params = ctx.accounts.config.params;
    let risk = params.risk();
    let line = &ctx.accounts.line;
    let pool_key = ctx.accounts.pool.key();
    let agent_key = line.agent;
    let line_seeds: &[&[u8]] = &[LINE_SEED, pool_key.as_ref(), agent_key.as_ref(), &[line.bump]];
    let line_ai = ctx.accounts.line.to_account_info();
    let tp = &ctx.accounts.token_program;
    let mint = &ctx.accounts.usdc_mint;

    // Defaulted line: revenue recovers the written-off principal first.
    if line.status == LineStatus::Defaulted {
        let recover = amount.min(line.written_off);
        transfer(tp, &ctx.accounts.lockbox, &ctx.accounts.vault, &line_ai, mint, recover, &[line_seeds])?;
        transfer(tp, &ctx.accounts.lockbox, &ctx.accounts.agent_usdc, &line_ai, mint, amount - recover, &[line_seeds])?;
        let pool = &mut ctx.accounts.pool;
        pool.idle += recover;
        pool.total_losses = pool.total_losses.saturating_sub(recover);
        let line = &mut ctx.accounts.line;
        line.written_off -= recover;
        line.total_repaid += recover;
        emit!(Swept {
            line: line.key(), amount, to_principal: recover, to_pool_fee: 0, to_insurance: 0,
            to_reserve: 0, to_agent: amount - recover, seized: true, owed_after: line.written_off,
        });
        return Ok(());
    }

    let seize = matches!(line.status, LineStatus::Late | LineStatus::Frozen);
    let reserve_target = math(runway_math::bps_of(line.limit, params.reserve_target_bps))?;
    let s = math(runway_math::sweep_split(
        &risk,
        amount,
        line.principal_owed,
        line.fee_owed,
        params.repay_bps,
        params.holdback_bps,
        line.reserve,
        reserve_target,
        seize,
    ))?;

    let to_vault = s.to_pool_principal + s.to_pool_fee;
    transfer(tp, &ctx.accounts.lockbox, &ctx.accounts.vault, &line_ai, mint, to_vault, &[line_seeds])?;
    transfer(tp, &ctx.accounts.lockbox, &ctx.accounts.insurance_vault, &line_ai, mint, s.to_insurance, &[line_seeds])?;
    transfer(tp, &ctx.accounts.lockbox, &ctx.accounts.reserve_vault, &line_ai, mint, s.to_reserve, &[line_seeds])?;
    transfer(tp, &ctx.accounts.lockbox, &ctx.accounts.agent_usdc, &line_ai, mint, s.to_agent, &[line_seeds])?;

    let pool = &mut ctx.accounts.pool;
    let line = &mut ctx.accounts.line;
    pool.idle += to_vault;
    pool.outstanding_principal = pool.outstanding_principal.saturating_sub(s.to_pool_principal);
    pool.insurance += s.to_insurance;
    pool.total_fees_earned += s.to_pool_fee + s.to_insurance;

    line.principal_owed -= s.to_pool_principal;
    line.fee_owed -= s.to_pool_fee + s.to_insurance;
    line.reserve += s.to_reserve;
    line.total_repaid += s.to_pool_principal + s.to_pool_fee + s.to_insurance;

    if line.owed() == 0 && (s.to_pool_principal + s.to_pool_fee + s.to_insurance) > 0 {
        // Cycle fully repaid: step up the ramp, restore health if it was late.
        line.repaid_cycles = line.repaid_cycles.saturating_add(1);
        line.due_slot = 0;
        if line.status == LineStatus::Late {
            line.status = LineStatus::Active;
        }
    }
    rebook_provision(pool, line);

    emit!(Swept {
        line: line.key(),
        amount,
        to_principal: s.to_pool_principal,
        to_pool_fee: s.to_pool_fee,
        to_insurance: s.to_insurance,
        to_reserve: s.to_reserve,
        to_agent: s.to_agent,
        seized: seize,
        owed_after: line.owed(),
    });
    Ok(())
}

// ---------------------------------------------------------------- mark late

#[derive(Accounts)]
pub struct MarkLate<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [LINE_SEED, pool.key().as_ref(), line.agent.as_ref()], bump = line.bump, has_one = pool)]
    pub line: Box<Account<'info, CreditLine>>,
}

/// Permissionless: once past due with debt, 100% of revenue is seized and draws stop.
pub fn handle_mark_late(ctx: Context<MarkLate>) -> Result<()> {
    let line = &mut ctx.accounts.line;
    require!(line.status == LineStatus::Active, RunwayError::BadLineState);
    require!(line.owed() > 0 && line.due_slot > 0 && now_slot()? > line.due_slot, RunwayError::NotPastDue);
    line.status = LineStatus::Late;
    emit!(LineLate { line: line.key(), owed: line.owed() });
    Ok(())
}

// ---------------------------------------------------------------- freeze

#[derive(Accounts)]
pub struct Freeze<'info> {
    /// Watchdog or guardian.
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [LINE_SEED, pool.key().as_ref(), line.agent.as_ref()], bump = line.bump, has_one = pool)]
    pub line: Box<Account<'info, CreditLine>>,
}

/// Risk signal (e.g. payTo no longer the lockbox, revenue collapse).
/// Stops new draws, seizes all revenue, and books an expected-loss provision
/// so lender share price reflects the risk immediately.
pub fn handle_freeze(ctx: Context<Freeze>, reason: u16) -> Result<()> {
    let c = &ctx.accounts.config;
    let k = ctx.accounts.authority.key();
    require!(k == c.watchdog || k == c.guardian, RunwayError::Unauthorized);
    let line = &mut ctx.accounts.line;
    require!(matches!(line.status, LineStatus::Active | LineStatus::Late), RunwayError::BadLineState);
    line.status = LineStatus::Frozen;
    rebook_provision(&mut ctx.accounts.pool, line);
    emit!(LineFrozen { line: line.key(), reason, provision: line.provision });
    Ok(())
}

#[derive(Accounts)]
pub struct Unfreeze<'info> {
    /// Guardian or admin only (the watchdog cannot unfreeze).
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [LINE_SEED, pool.key().as_ref(), line.agent.as_ref()], bump = line.bump, has_one = pool)]
    pub line: Box<Account<'info, CreditLine>>,
}

pub fn handle_unfreeze(ctx: Context<Unfreeze>) -> Result<()> {
    let c = &ctx.accounts.config;
    let k = ctx.accounts.authority.key();
    require!(k == c.guardian || k == c.admin, RunwayError::Unauthorized);
    let line = &mut ctx.accounts.line;
    require!(line.status == LineStatus::Frozen, RunwayError::BadLineState);
    let past_due = line.owed() > 0 && line.due_slot > 0 && now_slot()? > line.due_slot;
    line.status = if past_due { LineStatus::Late } else { LineStatus::Active };
    rebook_provision(&mut ctx.accounts.pool, line);
    emit!(LineUnfrozen { line: line.key() });
    Ok(())
}

// ---------------------------------------------------------------- default

#[derive(Accounts)]
pub struct DefaultLine<'info> {
    /// Permissionless after due + grace.
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut, seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump,
        has_one = vault, has_one = insurance_vault, has_one = usdc_mint
    )]
    pub pool: Box<Account<'info, Pool>>,
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub insurance_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut, seeds = [LINE_SEED, pool.key().as_ref(), line.agent.as_ref()], bump = line.bump,
        has_one = pool, has_one = lockbox, has_one = bond_vault, has_one = reserve_vault
    )]
    pub line: Box<Account<'info, CreditLine>>,
    #[account(mut)]
    pub lockbox: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub bond_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

/// Loss waterfall: lockbox balance -> agent bond -> agent reserve ->
/// insurance fund -> (junior, future) -> senior lenders.
/// Any bond left after covering the loss is slashed to the insurance fund.
pub fn handle_default(ctx: Context<DefaultLine>) -> Result<()> {
    let params = ctx.accounts.config.params;
    let line = &ctx.accounts.line;
    require!(matches!(line.status, LineStatus::Late | LineStatus::Frozen), RunwayError::BadLineState);
    require!(line.open_draws == 0, RunwayError::OpenDraws);
    require!(line.principal_owed > 0, RunwayError::BadLineState);
    let deadline = line
        .due_slot
        .checked_add(params.grace_slots)
        .ok_or(error!(RunwayError::MathOverflow))?;
    require!(line.due_slot > 0 && now_slot()? > deadline, RunwayError::GraceActive);

    let pool_key = ctx.accounts.pool.key();
    let agent_key = line.agent;
    let line_seeds: &[&[u8]] = &[LINE_SEED, pool_key.as_ref(), agent_key.as_ref(), &[line.bump]];
    let config_key = ctx.accounts.config.key();
    let pool_seeds: &[&[u8]] = &[POOL_SEED, config_key.as_ref(), &[ctx.accounts.pool.bump]];
    let line_ai = ctx.accounts.line.to_account_info();
    let pool_ai = ctx.accounts.pool.to_account_info();
    let tp = &ctx.accounts.token_program;
    let mint = &ctx.accounts.usdc_mint;

    // 0. Whatever sits in the lockbox is seized first (can't be used to block default).
    let principal = line.principal_owed;
    let from_lockbox = ctx.accounts.lockbox.amount.min(principal);
    transfer(tp, &ctx.accounts.lockbox, &ctx.accounts.vault, &line_ai, mint, from_lockbox, &[line_seeds])?;
    let loss = principal - from_lockbox;

    let bond_bal = ctx.accounts.bond_vault.amount;
    let reserve_bal = ctx.accounts.reserve_vault.amount;
    let w = runway_math::loss_waterfall(loss, bond_bal, reserve_bal, ctx.accounts.pool.insurance, 0);

    transfer(tp, &ctx.accounts.bond_vault, &ctx.accounts.vault, &line_ai, mint, w.from_bond, &[line_seeds])?;
    transfer(tp, &ctx.accounts.reserve_vault, &ctx.accounts.vault, &line_ai, mint, w.from_reserve, &[line_seeds])?;
    transfer(tp, &ctx.accounts.insurance_vault, &ctx.accounts.vault, &pool_ai, mint, w.from_insurance, &[pool_seeds])?;
    let bond_left = bond_bal - w.from_bond;
    transfer(tp, &ctx.accounts.bond_vault, &ctx.accounts.insurance_vault, &line_ai, mint, bond_left, &[line_seeds])?;
    let reserve_left = reserve_bal - w.from_reserve;
    transfer(tp, &ctx.accounts.reserve_vault, &ctx.accounts.insurance_vault, &line_ai, mint, reserve_left, &[line_seeds])?;

    let recovered = from_lockbox + w.from_bond + w.from_reserve + w.from_insurance;
    let pool = &mut ctx.accounts.pool;
    let line = &mut ctx.accounts.line;
    pool.idle += recovered;
    pool.outstanding_principal = pool.outstanding_principal.saturating_sub(principal);
    pool.provisions = pool.provisions.saturating_sub(line.provision);
    pool.insurance = pool.insurance - w.from_insurance + bond_left + reserve_left;
    pool.total_losses += w.to_senior;

    line.provision = 0;
    line.written_off = w.to_senior;
    line.principal_owed = 0;
    line.fee_owed = 0;
    line.bond = 0;
    line.reserve = 0;
    line.limit = 0;
    line.status = LineStatus::Defaulted;

    emit!(LineDefaulted {
        line: line.key(),
        loss,
        from_bond: w.from_bond,
        from_reserve: w.from_reserve,
        from_insurance: w.from_insurance,
        to_senior: w.to_senior,
        bond_slashed_to_insurance: bond_left + reserve_left,
    });
    Ok(())
}
