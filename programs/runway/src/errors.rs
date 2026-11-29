use anchor_lang::prelude::*;

#[error_code]
pub enum RunwayError {
    #[msg("Protocol is paused")]
    Paused,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Unauthorized signer")]
    Unauthorized,
    #[msg("Invalid parameters")]
    InvalidParams,
    #[msg("Timelock has not elapsed")]
    TimelockActive,
    #[msg("No pending parameter change")]
    NoPendingParams,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Not enough idle liquidity; retry after repayments")]
    InsufficientLiquidity,
    #[msg("Withdrawal cooldown has not elapsed")]
    CooldownActive,
    #[msg("Missing or malformed Ed25519 score verification instruction")]
    MissingScoreSignature,
    #[msg("Score was not signed by the configured scorer")]
    BadScorer,
    #[msg("Score payload does not match this program, pool or agent")]
    ScoreMismatch,
    #[msg("Score has expired")]
    ScoreExpired,
    #[msg("Score nonce already used")]
    ScoreReplay,
    #[msg("Score carries a hard risk flag")]
    HardRiskFlag,
    #[msg("Invalid tier")]
    InvalidTier,
    #[msg("Bond below minimum")]
    BondTooSmall,
    #[msg("Computed credit limit is zero")]
    ZeroLimit,
    #[msg("Credit line is not active")]
    LineNotActive,
    #[msg("Draw exceeds credit limit")]
    ExceedsLimit,
    #[msg("Draw would push pool utilization above cap")]
    ExceedsUtilization,
    #[msg("Draw exceeds per-supplier exposure cap")]
    ExceedsSupplierCap,
    #[msg("Supplier is not approved")]
    SupplierNotApproved,
    #[msg("Supplier payout account mismatch")]
    SupplierPayoutMismatch,
    #[msg("Draw is closed")]
    DrawClosed,
    #[msg("Settlement must be cumulative, increasing and within the draw amount")]
    BadSettlement,
    #[msg("Draw has not expired; only the agent may close it")]
    DrawNotExpired,
    #[msg("Line is not past due")]
    NotPastDue,
    #[msg("Grace period has not elapsed")]
    GraceActive,
    #[msg("Line has open draws; close them first")]
    OpenDraws,
    #[msg("Line still owes funds")]
    StillOwes,
    #[msg("Invalid line state for this action")]
    BadLineState,
    #[msg("Lockbox is empty")]
    NothingToSweep,
    #[msg("Token account owner mismatch")]
    OwnerMismatch,
}
