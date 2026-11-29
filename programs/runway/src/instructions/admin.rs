use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::errors::RunwayError;
use crate::events::*;
use crate::state::*;
use crate::utils::now_slot;

// ---------------------------------------------------------------- initialize

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitArgs {
    pub guardian: Pubkey,
    pub scorer: Pubkey,
    pub watchdog: Pubkey,
    pub params: Params,
    pub timelock_slots: u64,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// Should be a Squads multisig vault in production.
    pub admin: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(
        init, payer = payer, space = 8 + Pool::INIT_SPACE,
        seeds = [POOL_SEED, config.key().as_ref()], bump
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mint::token_program = token_program)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        init, payer = payer,
        seeds = [SHARES_SEED, pool.key().as_ref()], bump,
        mint::decimals = usdc_mint.decimals,
        mint::authority = pool,
        mint::token_program = token_program
    )]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(
        init, payer = payer,
        seeds = [VAULT_SEED, pool.key().as_ref()], bump,
        token::mint = usdc_mint, token::authority = pool, token::token_program = token_program
    )]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init, payer = payer,
        seeds = [INSURANCE_SEED, pool.key().as_ref()], bump,
        token::mint = usdc_mint, token::authority = pool, token::token_program = token_program
    )]
    pub insurance_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize(ctx: Context<Initialize>, args: InitArgs) -> Result<()> {
    require!(args.params.is_sane(), RunwayError::InvalidParams);
    require!(args.timelock_slots > 0, RunwayError::InvalidParams);

    let config = &mut ctx.accounts.config;
    config.admin = ctx.accounts.admin.key();
    config.guardian = args.guardian;
    config.scorer = args.scorer;
    config.watchdog = args.watchdog;
    config.usdc_mint = ctx.accounts.usdc_mint.key();
    config.paused = false;
    config.params = args.params;
    config.pending_params = None;
    config.pending_eta_slot = 0;
    config.timelock_slots = args.timelock_slots;
    config.bump = ctx.bumps.config;

    let pool = &mut ctx.accounts.pool;
    pool.config = config.key();
    pool.usdc_mint = ctx.accounts.usdc_mint.key();
    pool.share_mint = ctx.accounts.share_mint.key();
    pool.vault = ctx.accounts.vault.key();
    pool.insurance_vault = ctx.accounts.insurance_vault.key();
    pool.bump = ctx.bumps.pool;
    pool.vault_bump = ctx.bumps.vault;
    pool.insurance_bump = ctx.bumps.insurance_vault;
    pool.share_mint_bump = ctx.bumps.share_mint;
    Ok(())
}

// ------------------------------------------------------- timelocked params

#[derive(Accounts)]
pub struct ProposeParams<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ RunwayError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
}

pub fn handle_propose_params(ctx: Context<ProposeParams>, params: Params) -> Result<()> {
    require!(params.is_sane(), RunwayError::InvalidParams);
    let c = &mut ctx.accounts.config;
    let eta = now_slot()?
        .checked_add(c.timelock_slots)
        .ok_or(error!(RunwayError::MathOverflow))?;
    c.pending_params = Some(params);
    c.pending_eta_slot = eta;
    emit!(ParamsProposed { eta_slot: eta });
    Ok(())
}

#[derive(Accounts)]
pub struct ApplyParams<'info> {
    /// Permissionless once the timelock has elapsed.
    pub caller: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

pub fn handle_apply_params(ctx: Context<ApplyParams>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    let p = c.pending_params.ok_or(error!(RunwayError::NoPendingParams))?;
    require!(now_slot()? >= c.pending_eta_slot, RunwayError::TimelockActive);
    c.params = p;
    c.pending_params = None;
    c.pending_eta_slot = 0;
    emit!(ParamsApplied {});
    Ok(())
}

#[derive(Accounts)]
pub struct CancelParams<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

/// Admin or guardian can veto a pending change during the timelock.
pub fn handle_cancel_params(ctx: Context<CancelParams>) -> Result<()> {
    let c = &mut ctx.accounts.config;
    let k = ctx.accounts.authority.key();
    require!(k == c.admin || k == c.guardian, RunwayError::Unauthorized);
    c.pending_params = None;
    c.pending_eta_slot = 0;
    Ok(())
}

// ---------------------------------------------------------------- pause

#[derive(Accounts)]
pub struct SetPaused<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

/// Guardian can pause; only admin can unpause.
pub fn handle_set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
    let c = &mut ctx.accounts.config;
    let k = ctx.accounts.authority.key();
    if paused {
        require!(k == c.admin || k == c.guardian, RunwayError::Unauthorized);
    } else {
        require!(k == c.admin, RunwayError::Unauthorized);
    }
    c.paused = paused;
    emit!(PausedSet { paused });
    Ok(())
}

#[derive(Accounts)]
pub struct SetRoles<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ RunwayError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
}

pub fn handle_set_roles(ctx: Context<SetRoles>, guardian: Pubkey, scorer: Pubkey, watchdog: Pubkey) -> Result<()> {
    let c = &mut ctx.accounts.config;
    c.guardian = guardian;
    c.scorer = scorer;
    c.watchdog = watchdog;
    Ok(())
}

// ---------------------------------------------------------------- suppliers

#[derive(Accounts)]
#[instruction(name: String)]
pub struct RegisterSupplier<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ RunwayError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: supplier signing authority; stored only.
    pub supplier_authority: UncheckedAccount<'info>,
    #[account(
        token::mint = pool.usdc_mint,
        token::authority = supplier_authority,
    )]
    pub supplier_payout: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init, payer = payer, space = 8 + Supplier::INIT_SPACE,
        seeds = [SUPPLIER_SEED, pool.key().as_ref(), supplier_authority.key().as_ref()], bump
    )]
    pub supplier: Box<Account<'info, Supplier>>,
    pub system_program: Program<'info, System>,
}

pub fn handle_register_supplier(ctx: Context<RegisterSupplier>, name: String) -> Result<()> {
    require!(name.len() <= 32, RunwayError::InvalidParams);
    let s = &mut ctx.accounts.supplier;
    s.pool = ctx.accounts.pool.key();
    s.authority = ctx.accounts.supplier_authority.key();
    s.payout = ctx.accounts.supplier_payout.key();
    s.outstanding = 0;
    s.approved = true;
    s.name = name;
    s.bump = ctx.bumps.supplier;
    Ok(())
}

#[derive(Accounts)]
pub struct SetSupplierApproved<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, constraint = supplier.pool == pool.key())]
    pub supplier: Box<Account<'info, Supplier>>,
    #[account(seeds = [POOL_SEED, config.key().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
}

/// Guardian may revoke instantly; only admin may (re)approve.
pub fn handle_set_supplier_approved(ctx: Context<SetSupplierApproved>, approved: bool) -> Result<()> {
    let c = &ctx.accounts.config;
    let k = ctx.accounts.authority.key();
    if approved {
        require!(k == c.admin, RunwayError::Unauthorized);
    } else {
        require!(k == c.admin || k == c.guardian, RunwayError::Unauthorized);
    }
    ctx.accounts.supplier.approved = approved;
    Ok(())
}
