# Runway threat model

Runway lends unsecured working capital to software. The design assumes every borrower is adversarial and every off-chain component can fail. This file lists each attack we considered, the defense, and where the defense lives in code.

**Status:** hackathon build on devnet. Not audited. Do not deposit real funds.

## Design principles

1. **Borrowed money never reaches the agent.** Draws go into escrow that can only pay an approved supplier's registered payout account. Unused funds return to the pool. (`instructions/draw.rs`)
2. **Repayment is structural.** The agent's x402 `payTo` is its credit-line PDA. Revenue lands in a lockbox the program controls, and anyone can call `sweep`. (`instructions/risk.rs::handle_sweep`)
3. **On-chain facts decide consequences.** The watchdog can only freeze a line. Default and slashing need the due slot plus grace to pass on-chain. (`handle_mark_late`, `handle_default`)
4. **The program re-checks every hard limit.** The off-chain scorer only proposes. Caps on revenue, bond, tier, pool share, utilization and supplier exposure are all enforced in `runway_math::check_draw` and `credit_limit`.
5. **Rounding always favours the pool.**

## Attacks and defenses

| # | Attack | Defense | Where |
|---|---|---|---|
| 1 | **Fake revenue** (wash trading, self-payment) | The scorer excludes self-payments, circular flows (agent → payer → agent) and payers younger than 7 days. A wash share above 30% is a hard flag, so no signature is issued. | `offchain/src/scorer.ts` |
| 2 | **Sybil payers / one operator, many agents** | Funding-graph clustering: payers sharing the agent's funding root are excluded, with exchange wallets whitelisted as public funders. Small starting limits (25% ramp) and a bond on every line cap the damage. | `scorer.ts::fundingRoot`, `runway_math::ramp_bps` |
| 3 | **Agent changes x402 `payTo`** | The holdback reserve has already accumulated. The watchdog sees the new payTo in the 402 response and calls `freeze`: draws stop, all revenue is seized, a provision is booked. Default follows the on-chain deadline. | `watchdog.ts`, `handle_freeze`, `handle_default` |
| 4 | **Agent colludes with a fake supplier** | Suppliers are registered by the admin (multisig) and can be revoked instantly by the guardian. Exposure per supplier is capped at 20% of the book. Settlement needs both agent and supplier signatures and is cumulative and bounded. | `handle_register_supplier`, `check_draw`, `handle_settle_draw` |
| 5 | **Scorer key stolen / score replay** | Ed25519 verification via instruction introspection. Exactly one signature, every offset inside the verify instruction (`0xFFFF`), a domain-separated 139-byte payload bound to program, pool and agent, slot expiry, and a strictly increasing nonce. Program caps still apply whatever the score says. The key can be rotated with `set_roles`. | `utils.rs::verify_score` |
| 6 | **Admin key stolen** (the Drift lesson) | Admin should be a Squads multisig. Parameter changes are timelocked (`propose_params` → `apply_params`), and the guardian can veto them. `Params::is_sane` bounds every value even after the timelock. The guardian can pause and freeze but can't move funds. No durable-nonce admin paths. | `admin.rs`, `state.rs::Params::is_sane` |
| 7 | **Share-inflation attack by the first depositor** | Virtual shares and assets offset. NAV uses the tracked `idle` balance, so tokens donated to the vault are ignored. Tested: the attacker loses more than 99%. | `runway_math::shares_for_deposit` |
| 8 | **Rounding and overflow** | u128 intermediates, checked math, `overflow-checks = true` in release. Deposits round shares down, redemptions round assets down, burns round up. 400k randomized property cases. | `crates/runway-math` |
| 9 | **Account substitution** | Anchor `seeds`/`bump` with stored canonical bumps, `has_one` on every cross-reference, mint and authority constraints on every token account, and `transfer_checked` everywhere. The instructions sysvar is address-constrained. | all instruction contexts |
| 10 | **Hostile token extensions** | The pool is bound to one mint at init, and every transfer uses `transfer_checked`. Use plain USDC. Recommended: reject Token-2022 mints that have transfer hooks, transfer fees or a permanent delegate. | `admin.rs::Initialize` |
| 11 | **`sweep` griefing / front-running** | `sweep` is permissionless and deterministic, so the outcome doesn't depend on who calls it. Dust sent to a lockbox can't block default, because default seizes the lockbox first. | `handle_sweep`, `handle_default` |
| 12 | **Bank run / informed lender exit** | 80% utilization cap. Withdrawals burn shares now and are priced when claimed after a cooldown, so a lender who sees a freeze coming still shares the booked provision. | `handle_request_withdraw`, `handle_claim_withdraw` |
| 13 | **Overpayment through escrow timing** (found by our fuzzer) | If sweeps repay principal that is still in escrow, `close_draw` returns only the still-owed part to the pool and refunds the excess to the agent. Without this, the pool would be paid twice. | `handle_close_draw` |

## Off-chain AI and web components

- **Agent LLM review** (`src/agent.ts`): the borrowing decision comes from fixed rules. The LLM can only explain or veto, never raise the amount. Tested with an LLM reply that tries to borrow 1,000,000. Malformed or failed replies fall back to the rule-based text.
- **Website due diligence** (`src/diligence.ts`): only adjusts the score. It can't override an on-chain hard flag. Web text is treated as data, and nothing scraped is executed or followed.
- **API keys:** the dashboard keeps the ElevenLabs key in the browser only. The Supabase service key is used only by server-side scripts; the dashboard uses the anon key under read-only RLS.

## Loss waterfall

When a line defaults:

1. Seize the lockbox balance
2. Agent bond
3. Agent reserve
4. Insurance fund (10% of all fees)
5. Junior tranche (planned)
6. Senior lenders

Any bond left after covering the loss is slashed to the insurance fund. Revenue that reaches a defaulted line's lockbox later is swept to lenders until the written-off amount is recovered.

## Invariants (fuzz-tested on the protocol model)

- Vault balance = tracked `idle`; insurance vault = tracked `insurance`.
- Sum of line principal = pool `outstanding`; sum of line provisions = pool `provisions`.
- Tokens are conserved across every account (lenders, vaults, escrows, lockboxes, bonds, reserves, suppliers, agents).
- A frozen line's provision always equals `principal − bond − reserve` (floored at 0).
- Only `RunwayError`s may occur. Any other exception fails the fuzz run.

Run them: `cd offchain && npm test` (5 seeds × 3,000 random operations).

## Known limits

- **Future revenue can't be fully enforced.** A determined agent can stop selling or move to a new identity. The design limits the damage instead: purpose-bound draws, bond, reserve, ramped limits, and a public default record. Unsecured credit always works this way.
- **The scorer is a trusted signer.** Mitigations: program-enforced caps, expiry, nonces, key rotation. Next step: publish scores as attestations and use a threshold of scorers.
- **The watchdog can freeze wrongly.** A freeze stops new draws but can't take funds. The guardian or admin can unfreeze.
- **Not yet done:** an external audit, Trident fuzzing of the compiled program, and LiteSVM tests mirroring `offchain/test/engine.test.ts`.
