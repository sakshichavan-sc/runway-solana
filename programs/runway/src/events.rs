use anchor_lang::prelude::*;

#[event]
pub struct Deposited {
    pub lender: Pubkey,
    pub amount: u64,
    pub shares: u64,
    pub nav_after: u64,
}

#[event]
pub struct WithdrawRequested {
    pub lender: Pubkey,
    pub shares: u64,
    pub unlock_slot: u64,
}

#[event]
pub struct WithdrawClaimed {
    pub lender: Pubkey,
    pub shares: u64,
    pub amount: u64,
}

#[event]
pub struct LineOpened {
    pub line: Pubkey,
    pub agent: Pubkey,
    pub tier: u8,
    pub limit: u64,
    pub bond: u64,
    pub risk_flags: u16,
}

#[event]
pub struct ScoreRefreshed {
    pub line: Pubkey,
    pub tier: u8,
    pub limit: u64,
    pub risk_flags: u16,
}

#[event]
pub struct Drawn {
    pub line: Pubkey,
    pub draw: Pubkey,
    pub supplier: Pubkey,
    pub amount: u64,
    pub fee: u64,
    pub fee_bps: u64,
    pub due_slot: u64,
}

#[event]
pub struct Settled {
    pub draw: Pubkey,
    pub supplier: Pubkey,
    pub delta: u64,
    pub cumulative: u64,
}

#[event]
pub struct DrawClosed {
    pub draw: Pubkey,
    pub returned: u64,
}

#[event]
pub struct Swept {
    pub line: Pubkey,
    pub amount: u64,
    pub to_principal: u64,
    pub to_pool_fee: u64,
    pub to_insurance: u64,
    pub to_reserve: u64,
    pub to_agent: u64,
    pub seized: bool,
    pub owed_after: u64,
}

#[event]
pub struct LineLate {
    pub line: Pubkey,
    pub owed: u64,
}

#[event]
pub struct LineFrozen {
    pub line: Pubkey,
    pub reason: u16,
    pub provision: u64,
}

#[event]
pub struct LineUnfrozen {
    pub line: Pubkey,
}

#[event]
pub struct LineDefaulted {
    pub line: Pubkey,
    pub loss: u64,
    pub from_bond: u64,
    pub from_reserve: u64,
    pub from_insurance: u64,
    pub to_senior: u64,
    pub bond_slashed_to_insurance: u64,
}

#[event]
pub struct LineClosed {
    pub line: Pubkey,
    pub bond_returned: u64,
    pub reserve_returned: u64,
}

#[event]
pub struct ParamsProposed {
    pub eta_slot: u64,
}

#[event]
pub struct ParamsApplied {}

#[event]
pub struct PausedSet {
    pub paused: bool,
}
