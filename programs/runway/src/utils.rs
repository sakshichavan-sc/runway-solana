use anchor_lang::prelude::*;
use anchor_lang::solana_program::{ed25519_program, sysvar::instructions as ix_sysvar};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::errors::RunwayError;
use crate::state::*;

pub fn math<T>(r: core::result::Result<T, runway_math::MathError>) -> Result<T> {
    r.map_err(|_| error!(RunwayError::MathOverflow))
}

pub fn now_slot() -> Result<u64> {
    Ok(Clock::get()?.slot)
}

/// SPL / Token-2022 safe transfer (always `transfer_checked`).
pub fn transfer<'info>(
    token_program: &Interface<'info, TokenInterface>,
    from: &InterfaceAccount<'info, TokenAccount>,
    to: &InterfaceAccount<'info, TokenAccount>,
    authority: &AccountInfo<'info>,
    mint: &InterfaceAccount<'info, Mint>,
    amount: u64,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let accounts = TransferChecked {
        from: from.to_account_info(),
        mint: mint.to_account_info(),
        to: to.to_account_info(),
        authority: authority.clone(),
    };
    let ctx = if signer_seeds.is_empty() {
        CpiContext::new(token_program.to_account_info(), accounts)
    } else {
        CpiContext::new_with_signer(token_program.to_account_info(), accounts, signer_seeds)
    };
    token_interface::transfer_checked(ctx, amount, mint.decimals)
}

/// Verify that the instruction immediately preceding this one is an Ed25519
/// signature-verification instruction over a `ScorePayload` signed by `scorer`.
///
/// Security notes (see SECURITY.md threat 5):
/// - exactly one signature;
/// - all offsets must point inside the Ed25519 instruction itself
///   (`instruction_index == u16::MAX`), so data cannot be smuggled from another ix;
/// - the payload is domain-separated and bound to program + pool + agent;
/// - expiry and a strictly increasing nonce prevent replay.
pub fn verify_score(
    instructions_sysvar: &AccountInfo,
    scorer: &Pubkey,
    pool: &Pubkey,
    agent: &Pubkey,
    last_nonce: u64,
) -> Result<ScorePayload> {
    require_keys_eq!(*instructions_sysvar.key, ix_sysvar::ID, RunwayError::MissingScoreSignature);
    let current = ix_sysvar::load_current_index_checked(instructions_sysvar)? as usize;
    require!(current > 0, RunwayError::MissingScoreSignature);
    let ix = ix_sysvar::load_instruction_at_checked(current - 1, instructions_sysvar)?;
    require_keys_eq!(ix.program_id, ed25519_program::ID, RunwayError::MissingScoreSignature);
    require!(ix.accounts.is_empty(), RunwayError::MissingScoreSignature);

    let d = &ix.data;
    // header: num_signatures(u8) + padding(u8) + 7 x u16 offsets
    require!(d.len() >= 16 && d[0] == 1, RunwayError::MissingScoreSignature);
    let rd = |o: usize| u16::from_le_bytes([d[o], d[o + 1]]);
    let sig_off = rd(2) as usize;
    let sig_ix = rd(4);
    let pk_off = rd(6) as usize;
    let pk_ix = rd(8);
    let msg_off = rd(10) as usize;
    let msg_len = rd(12) as usize;
    let msg_ix = rd(14);
    require!(
        sig_ix == u16::MAX && pk_ix == u16::MAX && msg_ix == u16::MAX,
        RunwayError::MissingScoreSignature
    );
    require!(
        sig_off + 64 <= d.len() && pk_off + 32 <= d.len() && msg_off + msg_len <= d.len(),
        RunwayError::MissingScoreSignature
    );

    let signer = Pubkey::new_from_array(d[pk_off..pk_off + 32].try_into().unwrap());
    require_keys_eq!(signer, *scorer, RunwayError::BadScorer);

    let payload = ScorePayload::parse(&d[msg_off..msg_off + msg_len]).ok_or(error!(RunwayError::ScoreMismatch))?;
    require_keys_eq!(payload.program, crate::ID, RunwayError::ScoreMismatch);
    require_keys_eq!(payload.pool, *pool, RunwayError::ScoreMismatch);
    require_keys_eq!(payload.agent, *agent, RunwayError::ScoreMismatch);
    require!(payload.expiry_slot >= now_slot()?, RunwayError::ScoreExpired);
    require!(payload.nonce > last_nonce, RunwayError::ScoreReplay);
    require!(payload.tier <= 2, RunwayError::InvalidTier);
    require!(payload.risk_flags & flags::HARD == 0, RunwayError::HardRiskFlag);
    Ok(payload)
}
