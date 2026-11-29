use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::instructions as ix_sysvar;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::errors::RunwayError;
use crate::events::*;
use crate::state::*;
use crate::utils::*;

fn compute_limit(config: &Config, pool: &Pool, line: &CreditLine) -> Result<u64> {
    let tier = runway_math::Tier::from_u8(line.tier).ok_or(error!(RunwayError::InvalidTier))?;
    math(runway_math::credit_limit(
        &config.params.risk(),
        line.verified_revenue_30d,
        line.bond,
        tier,
        pool.nav()?,
        line.repaid_cycles,
    ))
}

// ---------------------------------------------------------------- open line

/// Must be preceded (same tx) by an Ed25519 verify instruction over the
/// scorer-signed `ScorePayload`. After this succeeds, the agent sets its x402
/// `payTo` to the CreditLine PDA; payments land in the lockbox ATA.
#[derive(Accounts)]
pub struct OpenLine<'info> {
    #[account(mut)]
    pub agent: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump, has_one = usdc_mint)]
    pub pool: Box<Account<'info, Pool>>,
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        init, payer = agent, space = 8 + CreditLine::INIT_SPACE,
        seeds = [LINE_SEED, pool.key().as_ref(), agent.key().as_ref()], bump
    )]
    pub line: Box<Account<'info, CreditLine>>,
    #[account(
        init, payer = agent,
        associated_token::mint = usdc_mint,
        associated_token::authority = line,
        associated_token::token_program = token_program
    )]
    pub lockbox: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init, payer = agent,
        seeds = [BOND_SEED, line.key().as_ref()], bump,
        token::mint = usdc_mint, token::authority = line, token::token_program = token_program
    )]
    pub bond_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init, payer = agent,
        seeds = [RESERVE_SEED, line.key().as_ref()], bump,
        token::mint = usdc_mint, token::authority = line, token::token_program = token_program
    )]
    pub reserve_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = agent)]
    pub agent_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: address-constrained to the instructions sysvar.
    #[account(address = ix_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_open_line(ctx: Context<OpenLine>, bond: u64) -> Result<()> {
    let config = &ctx.accounts.config;
    require!(!config.paused, RunwayError::Paused);
    require!(bond >= config.params.min_bond, RunwayError::BondTooSmall);

    let score = verify_score(
        &ctx.accounts.instructions_sysvar.to_account_info(),
        &config.scorer,
        &ctx.accounts.pool.key(),
        &ctx.accounts.agent.key(),
        0,
    )?;

    transfer(
        &ctx.accounts.token_program,
        &ctx.accounts.agent_usdc,
        &ctx.accounts.bond_vault,
        &ctx.accounts.agent.to_account_info(),
        &ctx.accounts.usdc_mint,
        bond,
        &[],
    )?;

    let now = now_slot()?;
    let line = &mut ctx.accounts.line;
    line.pool = ctx.accounts.pool.key();
    line.agent = ctx.accounts.agent.key();
    line.lockbox = ctx.accounts.lockbox.key();
    line.bond_vault = ctx.accounts.bond_vault.key();
    line.reserve_vault = ctx.accounts.reserve_vault.key();
    line.status = LineStatus::Active;
    line.tier = score.tier;
    line.verified_revenue_30d = score.verified_revenue_30d;
    line.risk_flags = score.risk_flags;
    line.bond = bond;
    line.last_score_nonce = score.nonce;
    line.opened_slot = now;
    line.bump = ctx.bumps.line;
    line.bond_bump = ctx.bumps.bond_vault;
    line.reserve_bump = ctx.bumps.reserve_vault;
    let limit = compute_limit(config, &ctx.accounts.pool, line)?;
    require!(limit > 0, RunwayError::ZeroLimit);
    line.limit = limit;

    emit!(LineOpened {
        line: line.key(),
        agent: line.agent,
        tier: line.tier,
        limit: line.limit,
        bond,
        risk_flags: line.risk_flags,
    });
    Ok(())
}

// ------------------------------------------------------------ refresh score

#[derive(Accounts)]
pub struct RefreshScore<'info> {
    pub agent: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        mut, seeds = [LINE_SEED, pool.key().as_ref(), agent.key().as_ref()], bump = line.bump,
        has_one = agent, has_one = pool
    )]
    pub line: Box<Account<'info, CreditLine>>,
    /// CHECK: address-constrained to the instructions sysvar.
    #[account(address = ix_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
}

pub fn handle_refresh_score(ctx: Context<RefreshScore>) -> Result<()> {
    let config = &ctx.accounts.config;
    require!(!config.paused, RunwayError::Paused);
    let line = &ctx.accounts.line;
    require!(
        matches!(line.status, LineStatus::Active | LineStatus::Late),
        RunwayError::LineNotActive
    );
    let score = verify_score(
        &ctx.accounts.instructions_sysvar.to_account_info(),
        &config.scorer,
        &ctx.accounts.pool.key(),
        &ctx.accounts.agent.key(),
        line.last_score_nonce,
    )?;
    let line = &mut ctx.accounts.line;
    line.tier = score.tier;
    line.verified_revenue_30d = score.verified_revenue_30d;
    line.risk_flags = score.risk_flags;
    line.last_score_nonce = score.nonce;
    let limit = compute_limit(config, &ctx.accounts.pool, line)?;
    line.limit = limit;
    emit!(ScoreRefreshed { line: line.key(), tier: line.tier, limit: line.limit, risk_flags: line.risk_flags });
    Ok(())
}

// ---------------------------------------------------------------- close line

#[derive(Accounts)]
pub struct CloseLine<'info> {
    pub agent: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump, has_one = usdc_mint)]
    pub pool: Box<Account<'info, Pool>>,
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        mut, seeds = [LINE_SEED, pool.key().as_ref(), agent.key().as_ref()], bump = line.bump,
        has_one = agent, has_one = pool, has_one = bond_vault, has_one = reserve_vault, has_one = lockbox
    )]
    pub line: Box<Account<'info, CreditLine>>,
    #[account(mut)]
    pub bond_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub reserve_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub lockbox: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = agent)]
    pub agent_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

/// Healthy exit: nothing owed, no open draws, lockbox swept -> bond and reserve returned.
pub fn handle_close_line(ctx: Context<CloseLine>) -> Result<()> {
    let line = &ctx.accounts.line;
    require!(line.status == LineStatus::Active, RunwayError::BadLineState);
    require!(line.open_draws == 0, RunwayError::OpenDraws);
    require!(line.owed() == 0, RunwayError::StillOwes);
    require!(ctx.accounts.lockbox.amount == 0, RunwayError::BadLineState);

    let pool_key = ctx.accounts.pool.key();
    let agent_key = ctx.accounts.agent.key();
    let seeds: &[&[u8]] = &[LINE_SEED, pool_key.as_ref(), agent_key.as_ref(), &[line.bump]];
    let bond = ctx.accounts.bond_vault.amount;
    let reserve = ctx.accounts.reserve_vault.amount;
    let line_ai = ctx.accounts.line.to_account_info();
    transfer(&ctx.accounts.token_program, &ctx.accounts.bond_vault, &ctx.accounts.agent_usdc, &line_ai, &ctx.accounts.usdc_mint, bond, &[seeds])?;
    transfer(&ctx.accounts.token_program, &ctx.accounts.reserve_vault, &ctx.accounts.agent_usdc, &line_ai, &ctx.accounts.usdc_mint, reserve, &[seeds])?;

    let line = &mut ctx.accounts.line;
    line.bond = 0;
    line.reserve = 0;
    line.limit = 0;
    line.status = LineStatus::Closed;
    emit!(LineClosed { line: line.key(), bond_returned: bond, reserve_returned: reserve });
    Ok(())
}
