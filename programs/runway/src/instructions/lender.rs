use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{self, Burn, Mint, MintTo, TokenAccount, TokenInterface};

use crate::errors::RunwayError;
use crate::events::*;
use crate::state::*;
use crate::utils::*;

// ---------------------------------------------------------------- deposit

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub lender: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut, seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump,
        has_one = vault, has_one = share_mint, has_one = usdc_mint
    )]
    pub pool: Box<Account<'info, Pool>>,
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = lender)]
    pub lender_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = lender,
        associated_token::mint = share_mint,
        associated_token::authority = lender,
        associated_token::token_program = token_program
    )]
    pub lender_shares: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
    require!(!ctx.accounts.config.paused, RunwayError::Paused);
    require!(amount > 0, RunwayError::ZeroAmount);

    let pool = &ctx.accounts.pool;
    let nav = pool.nav()?;
    let supply = ctx
        .accounts
        .share_mint
        .supply
        .checked_add(pool.pending_withdraw_shares)
        .ok_or(error!(RunwayError::MathOverflow))?;
    let shares = math(runway_math::shares_for_deposit(amount, nav, supply))?;
    require!(shares > 0, RunwayError::ZeroAmount);

    transfer(
        &ctx.accounts.token_program,
        &ctx.accounts.lender_usdc,
        &ctx.accounts.vault,
        &ctx.accounts.lender.to_account_info(),
        &ctx.accounts.usdc_mint,
        amount,
        &[],
    )?;

    let config_key = ctx.accounts.config.key();
    let seeds: &[&[u8]] = &[POOL_SEED, config_key.as_ref(), &[pool.bump]];
    token_interface::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            MintTo {
                mint: ctx.accounts.share_mint.to_account_info(),
                to: ctx.accounts.lender_shares.to_account_info(),
                authority: ctx.accounts.pool.to_account_info(),
            },
            &[seeds],
        ),
        shares,
    )?;

    let pool = &mut ctx.accounts.pool;
    pool.idle = pool.idle.checked_add(amount).ok_or(error!(RunwayError::MathOverflow))?;
    emit!(Deposited { lender: ctx.accounts.lender.key(), amount, shares, nav_after: pool.nav()? });
    Ok(())
}

// --------------------------------------------------------- request withdraw

#[derive(Accounts)]
pub struct RequestWithdraw<'info> {
    #[account(mut)]
    pub lender: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump, has_one = share_mint)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = share_mint, token::authority = lender)]
    pub lender_shares: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init, payer = lender, space = 8 + WithdrawRequest::INIT_SPACE,
        seeds = [WITHDRAW_SEED, pool.key().as_ref(), lender.key().as_ref()], bump
    )]
    pub request: Account<'info, WithdrawRequest>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

/// Shares are burned now and priced at claim time, so any loss provisioned
/// during the cooldown is shared by the exiting lender (blocks informed exit).
pub fn handle_request_withdraw(ctx: Context<RequestWithdraw>, shares: u64) -> Result<()> {
    require!(shares > 0, RunwayError::ZeroAmount);
    token_interface::burn(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            Burn {
                mint: ctx.accounts.share_mint.to_account_info(),
                from: ctx.accounts.lender_shares.to_account_info(),
                authority: ctx.accounts.lender.to_account_info(),
            },
        ),
        shares,
    )?;
    let unlock = now_slot()?
        .checked_add(ctx.accounts.config.params.cooldown_slots)
        .ok_or(error!(RunwayError::MathOverflow))?;
    let r = &mut ctx.accounts.request;
    r.pool = ctx.accounts.pool.key();
    r.owner = ctx.accounts.lender.key();
    r.shares = shares;
    r.unlock_slot = unlock;
    r.bump = ctx.bumps.request;
    let pool = &mut ctx.accounts.pool;
    pool.pending_withdraw_shares = pool
        .pending_withdraw_shares
        .checked_add(shares)
        .ok_or(error!(RunwayError::MathOverflow))?;
    emit!(WithdrawRequested { lender: r.owner, shares, unlock_slot: unlock });
    Ok(())
}

// ----------------------------------------------------------- claim withdraw

#[derive(Accounts)]
pub struct ClaimWithdraw<'info> {
    #[account(mut)]
    pub lender: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        mut, seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump,
        has_one = vault, has_one = share_mint, has_one = usdc_mint
    )]
    pub pool: Box<Account<'info, Pool>>,
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = lender)]
    pub lender_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut, close = lender,
        seeds = [WITHDRAW_SEED, pool.key().as_ref(), lender.key().as_ref()], bump = request.bump,
        constraint = request.owner == lender.key() @ RunwayError::Unauthorized
    )]
    pub request: Account<'info, WithdrawRequest>,
    pub token_program: Interface<'info, TokenInterface>,
}

pub fn handle_claim_withdraw(ctx: Context<ClaimWithdraw>) -> Result<()> {
    require!(now_slot()? >= ctx.accounts.request.unlock_slot, RunwayError::CooldownActive);
    let shares = ctx.accounts.request.shares;
    let pool = &ctx.accounts.pool;
    let nav = pool.nav()?;
    let supply = ctx
        .accounts
        .share_mint
        .supply
        .checked_add(pool.pending_withdraw_shares)
        .ok_or(error!(RunwayError::MathOverflow))?;
    let amount = math(runway_math::assets_for_shares(shares, nav, supply))?;
    require!(amount <= pool.idle, RunwayError::InsufficientLiquidity);

    let config_key = ctx.accounts.config.key();
    let seeds: &[&[u8]] = &[POOL_SEED, config_key.as_ref(), &[pool.bump]];
    transfer(
        &ctx.accounts.token_program,
        &ctx.accounts.vault,
        &ctx.accounts.lender_usdc,
        &ctx.accounts.pool.to_account_info(),
        &ctx.accounts.usdc_mint,
        amount,
        &[seeds],
    )?;
    let pool = &mut ctx.accounts.pool;
    pool.idle -= amount;
    pool.pending_withdraw_shares -= shares;
    emit!(WithdrawClaimed { lender: ctx.accounts.lender.key(), shares, amount });
    Ok(())
}
