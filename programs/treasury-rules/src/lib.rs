//! Treasury rules: a prototype rules program for the treasury console.
//!
//! PROTOTYPE FOR THE SOLANA DEVNET PRE-ALPHA. NOT AUDITED. NOT SECURE.
//! The pre-alpha ika network is a mock that can sign anything with any
//! dWallet, so these rules decide what the console asks to sign, but they do
//! not bind the mock.
//!
//! An organization has members, an ordered list of rules, and a list of
//! approved recipients. Its dWallets are given to this program. Every payment
//! is checked against the rules in order, and the first rule that matches
//! decides: allow, needs approval, or block. Time locks and spending limits
//! apply on top. When a payment is allowed or
//! approved, this program builds the exact bytes to sign for its chain and
//! issues ika signature vouchers for them.
//!
//! The program follows the ika integrator invariants:
//! 1. Each wallet record is bound to one dWallet, at `["wallet", dwallet]`,
//!    and every voucher is issued for the dWallet of the payment's wallet.
//! 2. A wallet record is created by the dWallet's current owner, before the
//!    dWallet is handed to this program.

#![allow(unexpected_cfgs)]
#![allow(clippy::too_many_arguments)]

extern crate alloc;

use alloc::vec::Vec;
use anchor_lang::prelude::*;
use ika_dwallet_anchor::{DWalletContext, ID as IKA_PROGRAM_ID};

pub mod messages;
pub mod passkey;
pub mod price;
pub mod rules;

use messages::{BtcInput, BtcOutput, EthTransfer};
use rules::{evaluate, Decision};

// The address is set at build time by build.rs.
include!(concat!(env!("OUT_DIR"), "/program_id.rs"));

// ── Limits ──

pub const MAX_MEMBERS: usize = 8;
pub const MAX_RULES: usize = 8;
pub const MAX_RECIPIENTS: usize = 16;
pub const MAX_BTC_INPUTS: usize = 4;
pub const NAME_LEN: usize = 32;
pub const ADDRESS_LEN: usize = 34;

// ── Chains ──

pub const CHAIN_SOLANA: u8 = 0;
pub const CHAIN_ETHEREUM: u8 = 1;
pub const CHAIN_BITCOIN: u8 = 2;

// ── dWallet curves ──

const CURVE_SECP256K1: u16 = 0;
const CURVE_ED25519: u16 = 2;

// ── ika signature schemes ──

const SCHEME_ECDSA_KECCAK256: u16 = 0;
const SCHEME_ECDSA_DOUBLE_SHA256: u16 = 2;
const SCHEME_EDDSA_SHA512: u16 = 5;

// ── Member roles ──

pub const ROLE_ADMIN: u8 = 0;
pub const ROLE_APPROVER: u8 = 1;
pub const ROLE_AUDITOR: u8 = 2;

// ── Payment status ──

pub const STATUS_NEEDS_APPROVAL: u8 = 0;
pub const STATUS_READY: u8 = 1;
pub const STATUS_BLOCKED: u8 = 2;
pub const STATUS_REJECTED: u8 = 3;
pub const STATUS_SIGNING: u8 = 4;
/// Cancelled by an admin or approver after approval, before it was sent.
pub const STATUS_CANCELLED: u8 = 5;

/// `delay_rule_index` when no time lock applies.
pub const NO_TIME_LOCK: u8 = 255;

// ── Fee caps: a payment cannot spend more than this on network fees ──

/// The Ethereum fee cap: max_fee_per_gas * gas_limit, in wei (0.005 ETH).
pub const ETH_FEE_CAP_WEI: u128 = 5_000_000_000_000_000;
/// The most gas a transfer may be given. What a transfer needs depends on
/// the network's current gas schedule and on whether the recipient's account
/// already exists, so the backend estimates it. The fee cap above still bounds
/// the total fee, whatever the gas limit.
pub const ETH_MAX_GAS: u64 = 500_000;
/// The Bitcoin fee cap, in satoshis.
pub const BTC_FEE_CAP_SATS: u64 = 50_000;
/// Change below this is given to the fee instead of creating a dust output.
pub const BTC_DUST_SATS: u64 = 546;

/// The dWallet account layout (see the ika account reference).
const DWALLET_DISCRIMINATOR: u8 = 97;
const DWALLET_LEN: usize = 185;
const DW_OWNER: usize = 2;
const DW_CURVE: usize = 34;
const DW_STATE: usize = 36;
const DW_PUBLIC_KEY_LEN: usize = 37;
const DW_PUBLIC_KEY: usize = 38;
const DW_STATE_ACTIVE: u8 = 1;

/// The domain of a passkey challenge, so an assertion for this program
/// cannot be reused elsewhere.
const CHALLENGE_DOMAIN: &[u8] = b"treasury-console:v1:";

#[program]
pub mod treasury_rules {
    use super::*;

    /// Create an organization with its first members. The creator must be one
    /// of the admins in the list.
    pub fn create_org(
        ctx: Context<CreateOrg>,
        org_key: Pubkey,
        name: [u8; NAME_LEN],
        signer_request_key: [u8; 32],
        members: Vec<MemberInit>,
    ) -> Result<()> {
        require!(
            !members.is_empty() && members.len() <= MAX_MEMBERS,
            TreasuryError::TooManyMembers
        );
        let creator = ctx.accounts.creator.key();
        require!(
            members
                .iter()
                .any(|m| m.key == creator && m.role == ROLE_ADMIN),
            TreasuryError::CreatorNotAdmin
        );
        let org = &mut ctx.accounts.org;
        org.org_key = org_key;
        org.bump = ctx.bumps.org;
        org.name = name;
        org.signer_request_key = signer_request_key;
        org.frozen = false;
        org.payment_count = 0;
        org.change_count = 0;
        org.default_outcome = rules::OUTCOME_ALLOW;
        org.rules_version = 0;
        for init in members.iter() {
            push_member(org, init)?;
        }
        let org_address = org.key();
        let count = org.member_count;
        bump_change(org);
        emit!(OrgCreated {
            org: org_address,
            by: creator,
            member_count: count,
        });
        Ok(())
    }

    /// Add a member. Admins only.
    pub fn add_member(ctx: Context<AdminAction>, member: MemberInit) -> Result<()> {
        let org = &mut ctx.accounts.org;
        let admin = require_admin(org, &ctx.accounts.admin.key())?;
        push_member(org, &member)?;
        let index = org.member_count.saturating_sub(1);
        bump_change(org);
        emit!(MemberAdded {
            org: org.key(),
            by_member: admin,
            member_index: index,
            key: member.key,
            role: member.role,
            name: member.name,
        });
        Ok(())
    }

    /// Set the passkey a member approves with: a P-256 public key, 33 bytes
    /// compressed. Admins only.
    pub fn set_member_passkey(
        ctx: Context<AdminAction>,
        member_index: u8,
        passkey: [u8; 33],
    ) -> Result<()> {
        require!(
            passkey[0] == 0x02 || passkey[0] == 0x03,
            TreasuryError::InvalidPasskey
        );
        let org = &mut ctx.accounts.org;
        let admin = require_admin(org, &ctx.accounts.admin.key())?;
        require!(member_index < org.member_count, TreasuryError::UnknownMember);
        let member = &mut org.members[member_index as usize];
        member.passkey = passkey;
        member.has_passkey = true;
        bump_change(org);
        emit!(MemberPasskeySet {
            org: org.key(),
            by_member: admin,
            member_index,
        });
        Ok(())
    }

    /// Replace the rule list. Rules are checked in order, and the first rule
    /// that matches decides. Admins only.
    pub fn set_rules(ctx: Context<AdminAction>, new_rules: Vec<Rule>) -> Result<()> {
        require!(new_rules.len() <= MAX_RULES, TreasuryError::TooManyRules);
        let org = &mut ctx.accounts.org;
        let admin = require_admin(org, &ctx.accounts.admin.key())?;
        let approvers = rules::approver_count(org);
        for rule in new_rules.iter() {
            rules::validate(org, rule, approvers)?;
        }
        // A spending limit keeps its running total when the rules are saved
        // again, as long as its name, period, member and unit are unchanged.
        let old_rules = org.rules;
        let old_count = org.rule_count as usize;
        let old_spending = org.spending;
        org.rules = [Rule::default(); MAX_RULES];
        org.spending = [SpendingWindow::default(); MAX_RULES];
        for (i, rule) in new_rules.iter().enumerate() {
            org.rules[i] = *rule;
            if rule.outcome != rules::OUTCOME_SPENDING_LIMIT {
                continue;
            }
            let same = old_rules.iter().take(old_count).position(|o| {
                o.outcome == rules::OUTCOME_SPENDING_LIMIT
                    && o.name == rule.name
                    && o.period_seconds == rule.period_seconds
                    && o.approvals == rule.approvals
                    && o.delay_seconds == rule.delay_seconds
            });
            if let Some(j) = same {
                org.spending[i] = old_spending[j];
            }
        }
        org.rule_count = new_rules.len() as u8;
        org.rules_version = org.rules_version.saturating_add(1);
        bump_change(org);
        emit!(RulesChanged {
            org: org.key(),
            by_member: admin,
            rule_count: org.rule_count,
            rules: new_rules,
            change: org.change_count,
        });
        Ok(())
    }

    /// Replace the list of approved recipients. Admins only.
    pub fn set_recipients(ctx: Context<AdminAction>, recipients: Vec<Recipient>) -> Result<()> {
        require!(
            recipients.len() <= MAX_RECIPIENTS,
            TreasuryError::TooManyRecipients
        );
        for r in recipients.iter() {
            require!(
                address_len_ok(r.chain, r.len as usize, &r.address),
                TreasuryError::InvalidRecipient
            );
        }
        let org = &mut ctx.accounts.org;
        let admin = require_admin(org, &ctx.accounts.admin.key())?;
        org.recipients = [Recipient::default(); MAX_RECIPIENTS];
        for (i, r) in recipients.iter().enumerate() {
            org.recipients[i] = *r;
        }
        org.recipient_count = recipients.len() as u8;
        bump_change(org);
        emit!(RecipientsChanged {
            org: org.key(),
            by_member: admin,
            recipients,
            change: org.change_count,
        });
        Ok(())
    }

    /// Stop every payment. Any admin or approver can freeze.
    pub fn freeze(ctx: Context<AdminAction>) -> Result<()> {
        let org = &mut ctx.accounts.org;
        let by = require_approver(org, &ctx.accounts.admin.key())?;
        org.frozen = true;
        bump_change(org);
        emit!(FreezeChanged {
            org: org.key(),
            by_member: by,
            frozen: true,
        });
        Ok(())
    }

    /// Allow payments again. Admins only.
    pub fn unfreeze(ctx: Context<AdminAction>) -> Result<()> {
        let org = &mut ctx.accounts.org;
        let by = require_admin(org, &ctx.accounts.admin.key())?;
        org.frozen = false;
        bump_change(org);
        emit!(FreezeChanged {
            org: org.key(),
            by_member: by,
            frozen: false,
        });
        Ok(())
    }

    /// Put a dWallet under the organization. Signed by the dWallet's current
    /// owner, before the dWallet is handed to this program, and by an admin.
    pub fn register_wallet(ctx: Context<RegisterWallet>) -> Result<()> {
        let admin = require_admin(&ctx.accounts.org, &ctx.accounts.admin.key())?;
        let data = ctx.accounts.dwallet.try_borrow_data()?;
        require!(
            data.len() == DWALLET_LEN && data[0] == DWALLET_DISCRIMINATOR,
            TreasuryError::InvalidDWallet
        );
        require!(
            data[DW_OWNER..DW_OWNER + 32] == ctx.accounts.dwallet_owner.key().to_bytes(),
            TreasuryError::NotDWalletOwner
        );
        require!(data[DW_STATE] == DW_STATE_ACTIVE, TreasuryError::InvalidDWallet);
        let curve = u16::from_le_bytes([data[DW_CURVE], data[DW_CURVE + 1]]);
        let key_len = data[DW_PUBLIC_KEY_LEN] as usize;
        let wallet = &mut ctx.accounts.wallet;
        wallet.org = ctx.accounts.org.key();
        wallet.dwallet = ctx.accounts.dwallet.key();
        wallet.bump = ctx.bumps.wallet;
        wallet.eth_nonce = 0;
        match curve {
            CURVE_ED25519 => {
                require!(key_len == 32, TreasuryError::InvalidDWallet);
                wallet.kind = WALLET_KIND_SOLANA;
                wallet.public_key[..32].copy_from_slice(&data[DW_PUBLIC_KEY..DW_PUBLIC_KEY + 32]);
            }
            CURVE_SECP256K1 => {
                require!(key_len == 33, TreasuryError::InvalidDWallet);
                wallet.kind = WALLET_KIND_SECP256K1;
                wallet
                    .public_key
                    .copy_from_slice(&data[DW_PUBLIC_KEY..DW_PUBLIC_KEY + 33]);
                wallet.btc_pubkey_hash = hash160(&wallet.public_key);
            }
            _ => return err!(TreasuryError::UnsupportedCurve),
        }
        emit!(WalletRegistered {
            org: wallet.org,
            by_member: admin,
            wallet: wallet.key(),
            dwallet: wallet.dwallet,
            kind: wallet.kind,
        });
        Ok(())
    }

    /// Ask to pay. The rules decide at once: the payment is ready, needs
    /// approval, or is blocked. A blocked payment is kept, with the rule
    /// that blocked it, so the history shows it.
    /// Ask to pay. When a limit in dollars covers the payment, the first
    /// extra account is the Pyth price account for the coin.
    pub fn propose_payment(ctx: Context<ProposePayment>, args: ProposeArgs) -> Result<()> {
        let org = &mut ctx.accounts.org;
        let proposer = member_index(org, &ctx.accounts.proposer.key())
            .ok_or(TreasuryError::UnknownMember)?;
        let role = org.members[proposer as usize].role;
        require!(role != ROLE_AUDITOR, TreasuryError::NotAllowedForRole);

        let wallet = &ctx.accounts.wallet;
        match args.chain {
            CHAIN_SOLANA => {
                require!(wallet.kind == WALLET_KIND_SOLANA, TreasuryError::WrongChain);
                require!(args.amount <= u64::MAX as u128, TreasuryError::InvalidAmount);
            }
            CHAIN_ETHEREUM => {
                require!(wallet.kind == WALLET_KIND_SECP256K1, TreasuryError::WrongChain);
                require!(
                    args.eth_gas_limit > 0 && args.eth_gas_limit <= ETH_MAX_GAS,
                    TreasuryError::FeeTooHigh
                );
                require!(
                    args.eth_max_priority_fee_per_gas <= args.eth_max_fee_per_gas,
                    TreasuryError::FeeTooHigh
                );
                let max_fee = (args.eth_max_fee_per_gas as u128)
                    .checked_mul(args.eth_gas_limit as u128)
                    .ok_or(TreasuryError::FeeTooHigh)?;
                require!(max_fee <= ETH_FEE_CAP_WEI, TreasuryError::FeeTooHigh);
            }
            CHAIN_BITCOIN => {
                require!(wallet.kind == WALLET_KIND_SECP256K1, TreasuryError::WrongChain);
                require!(args.amount <= u64::MAX as u128, TreasuryError::InvalidAmount);
                require!(args.amount >= BTC_DUST_SATS as u128, TreasuryError::InvalidAmount);
                require!(args.btc_fee <= BTC_FEE_CAP_SATS, TreasuryError::FeeTooHigh);
            }
            _ => return err!(TreasuryError::WrongChain),
        }
        require!(args.amount > 0, TreasuryError::InvalidAmount);
        let recipient_len = args.recipient.len();
        require!(
            recipient_len <= ADDRESS_LEN,
            TreasuryError::InvalidRecipient
        );
        let mut recipient = [0u8; ADDRESS_LEN];
        recipient[..recipient_len].copy_from_slice(&args.recipient);
        require!(
            address_len_ok(args.chain, recipient_len, &recipient),
            TreasuryError::InvalidRecipient
        );
        if args.chain == CHAIN_SOLANA {
            require!(
                recipient[..32] != wallet.public_key[..32],
                TreasuryError::InvalidRecipient
            );
        }

        let now = Clock::get()?.unix_timestamp;
        // The payment's worth in dollars, when a Pyth price account came
        // with the request and its price is recent enough.
        let dollars = match ctx.remaining_accounts.first() {
            Some(account) => {
                let data = account.try_borrow_data()?;
                match price::read(&data, account.owner, args.chain, now)? {
                    Some(p) => Some(price::dollars(args.chain, args.amount, &p)?),
                    None => None,
                }
            }
            None => None,
        };
        let worth = rules::Worth { amount: args.amount, dollars };
        let mut decision: Decision = evaluate(org, proposer, args.chain, &recipient, recipient_len, &worth);
        let lock = rules::time_lock(org, proposer, args.chain, &recipient, recipient_len, &worth);
        // Spending limits apply to every payment the other rules let through.
        let mut limit_left = 0u128;
        let mut limit_resets_at = if decision.no_price { rules::NO_PRICE } else { 0i64 };
        let mut spend_mask = 0u8;
        if decision.outcome != rules::OUTCOME_BLOCK {
            match rules::over_limit(org, proposer, args.chain, &worth, now) {
                Some(over) => {
                    decision = Decision {
                        outcome: rules::OUTCOME_BLOCK,
                        rule_index: over.rule_index,
                        rule_name: over.rule_name,
                        approvals_needed: 0,
                        no_price: over.resets_at == rules::NO_PRICE,
                    };
                    limit_left = over.left;
                    limit_resets_at = over.resets_at;
                }
                // Counted from the request, so payments still waiting for
                // approval or in a time lock already use up the limit.
                None => {
                    spend_mask = rules::count_spending(org, proposer, args.chain, &worth, now)?;
                    // Kept for giving the dollars back if it is rejected or cancelled.
                    let counted_in_dollars = (0..MAX_RULES)
                        .any(|i| spend_mask & (1u8 << i) != 0 && rules::in_dollars(&org.rules[i]));
                    if counted_in_dollars {
                        limit_left = dollars.ok_or(TreasuryError::NoRecentPrice)?;
                    }
                }
            }
        }

        let index = org.payment_count;
        org.payment_count = index.checked_add(1).ok_or(TreasuryError::Overflow)?;

        let payment = &mut ctx.accounts.payment;
        payment.org = org.key();
        payment.wallet = wallet.key();
        payment.index = index;
        payment.bump = ctx.bumps.payment;
        payment.chain = args.chain;
        payment.recipient_len = recipient_len as u8;
        payment.recipient = recipient;
        payment.amount = args.amount;
        payment.memo = args.memo;
        payment.proposer = proposer;
        payment.created_at = now;
        payment.eth_chain_id = args.eth_chain_id;
        payment.eth_max_priority_fee_per_gas = args.eth_max_priority_fee_per_gas;
        payment.eth_max_fee_per_gas = args.eth_max_fee_per_gas;
        payment.eth_gas_limit = args.eth_gas_limit;
        payment.btc_fee = args.btc_fee;
        payment.rule_index = decision.rule_index;
        payment.rule_name = decision.rule_name;
        payment.approvals_needed = decision.approvals_needed;
        payment.approvals = 0;
        payment.rejections = 0;
        payment.cancelled_by = NO_TIME_LOCK;
        payment.spend_mask = spend_mask;
        payment.rules_version = org.rules_version;
        payment.limit_left = limit_left;
        payment.limit_resets_at = limit_resets_at;
        match &lock {
            Some(l) if decision.outcome != rules::OUTCOME_BLOCK => {
                payment.delay_rule_index = l.rule_index;
                payment.delay_rule_name = l.rule_name;
                payment.delay_seconds = l.delay_seconds;
            }
            _ => {
                payment.delay_rule_index = NO_TIME_LOCK;
                payment.delay_rule_name = [0u8; NAME_LEN];
                payment.delay_seconds = 0;
            }
        }
        payment.status = match decision.outcome {
            rules::OUTCOME_ALLOW => STATUS_READY,
            rules::OUTCOME_NEEDS_APPROVAL => STATUS_NEEDS_APPROVAL,
            _ => STATUS_BLOCKED,
        };
        if decision.outcome == rules::OUTCOME_ALLOW {
            mark_ready(payment, now)?;
        }
        // The request counts as the proposer's approval, when the proposer
        // is someone who can approve.
        if payment.status == STATUS_NEEDS_APPROVAL && can_approve(role) {
            payment.approvals = 1u16 << proposer;
            if 1 >= payment.approvals_needed {
                mark_ready(payment, now)?;
            }
        }

        emit!(PaymentProposed {
            org: payment.org,
            payment: payment.key(),
            index,
            by_member: proposer,
            chain: payment.chain,
            recipient: args.recipient,
            amount: payment.amount,
            status: payment.status,
            rule_index: payment.rule_index,
            rule_name: payment.rule_name,
            approvals_needed: payment.approvals_needed,
            delay_seconds: payment.delay_seconds,
            delay_rule_name: payment.delay_rule_name,
            release_at: payment.release_at,
        });
        Ok(())
    }

    /// Approve or reject a payment, as a member signing with their key.
    pub fn decide_with_key(ctx: Context<DecideWithKey>, approve: bool) -> Result<()> {
        let index = member_index(&ctx.accounts.org, &ctx.accounts.member.key())
            .ok_or(TreasuryError::UnknownMember)?;
        let payment_key = ctx.accounts.payment.key();
        record_decision(&mut ctx.accounts.org, &mut ctx.accounts.payment, payment_key, index, approve, false)
    }

    /// Approve or reject a payment with a passkey. The instruction before
    /// this one must be the secp256r1 precompile's check of the member's
    /// passkey assertion over this payment's challenge.
    pub fn decide_with_passkey(
        ctx: Context<DecideWithPasskey>,
        member_index: u8,
        approve: bool,
        client_data_json: Vec<u8>,
    ) -> Result<()> {
        let org = &ctx.accounts.org;
        require!(member_index < org.member_count, TreasuryError::UnknownMember);
        let member = org.members[member_index as usize];
        require!(member.has_passkey, TreasuryError::PasskeyMismatch);
        let payment_key = ctx.accounts.payment.key();
        let challenge = decision_challenge(&payment_key, approve);
        passkey::verify_passkey(
            &ctx.accounts.instructions.to_account_info(),
            &member.passkey,
            &challenge,
            &client_data_json,
        )?;
        record_decision(&mut ctx.accounts.org, &mut ctx.accounts.payment, payment_key, member_index, approve, true)
    }

    /// Cancel an approved payment before it is sent, for example during its
    /// time lock. Admins and approvers can cancel, even while frozen.
    pub fn cancel_with_key(ctx: Context<DecideWithKey>) -> Result<()> {
        let index = member_index(&ctx.accounts.org, &ctx.accounts.member.key())
            .ok_or(TreasuryError::UnknownMember)?;
        let payment_key = ctx.accounts.payment.key();
        record_cancel(&mut ctx.accounts.org, &mut ctx.accounts.payment, payment_key, index, false)
    }

    /// Cancel an approved payment with a passkey: the instruction before this
    /// one must check the passkey's assertion over the cancel challenge.
    pub fn cancel_with_passkey(
        ctx: Context<DecideWithPasskey>,
        member_index: u8,
        client_data_json: Vec<u8>,
    ) -> Result<()> {
        let org = &ctx.accounts.org;
        require!(member_index < org.member_count, TreasuryError::UnknownMember);
        let member = org.members[member_index as usize];
        require!(member.has_passkey, TreasuryError::PasskeyMismatch);
        let payment_key = ctx.accounts.payment.key();
        let challenge = action_challenge(&payment_key, b"cancel:");
        passkey::verify_passkey(
            &ctx.accounts.instructions.to_account_info(),
            &member.passkey,
            &challenge,
            &client_data_json,
        )?;
        record_cancel(&mut ctx.accounts.org, &mut ctx.accounts.payment, payment_key, member_index, true)
    }

    /// Issue the ika signature vouchers for a ready payment. Anyone can send
    /// this: every value that matters was fixed when the payment was
    /// checked. The caller supplies only what goes stale: a recent Solana
    /// blockhash, or the Bitcoin outputs to spend.
    pub fn execute_payment<'info>(
        ctx: Context<'info, ExecutePayment<'info>>,
        args: ExecuteArgs,
    ) -> Result<()> {
        let org = &ctx.accounts.org;
        require!(!org.frozen, TreasuryError::Frozen);
        let payment = &mut ctx.accounts.payment;
        require!(payment.status == STATUS_READY, TreasuryError::NotReady);
        require!(
            Clock::get()?.unix_timestamp >= payment.release_at,
            TreasuryError::TimeLocked
        );
        let wallet = &mut ctx.accounts.wallet;

        let mut messages_to_sign: Vec<(Vec<u8>, u16)> = Vec::new();
        match payment.chain {
            CHAIN_SOLANA => {
                let mut to = [0u8; 32];
                to.copy_from_slice(&payment.recipient[..32]);
                let mut from = [0u8; 32];
                from.copy_from_slice(&wallet.public_key[..32]);
                let m = messages::solana_transfer_message(
                    &from,
                    &to,
                    payment.amount as u64,
                    &args.solana_blockhash,
                );
                payment.solana_blockhash = args.solana_blockhash;
                messages_to_sign.push((m, SCHEME_EDDSA_SHA512));
            }
            CHAIN_ETHEREUM => {
                let mut to = [0u8; 20];
                to.copy_from_slice(&payment.recipient[..20]);
                let nonce = wallet.eth_nonce;
                wallet.eth_nonce = nonce.checked_add(1).ok_or(TreasuryError::Overflow)?;
                payment.eth_nonce = nonce;
                let m = messages::eth_transfer_message(&EthTransfer {
                    chain_id: payment.eth_chain_id,
                    nonce,
                    max_priority_fee_per_gas: payment.eth_max_priority_fee_per_gas,
                    max_fee_per_gas: payment.eth_max_fee_per_gas,
                    gas_limit: payment.eth_gas_limit,
                    to,
                    value: payment.amount,
                });
                messages_to_sign.push((m, SCHEME_ECDSA_KECCAK256));
            }
            CHAIN_BITCOIN => {
                let n = args.btc_inputs.len();
                require!(n > 0 && n <= MAX_BTC_INPUTS, TreasuryError::InvalidInputs);
                let inputs: Vec<BtcInput> = args
                    .btc_inputs
                    .iter()
                    .map(|i| BtcInput {
                        txid: i.txid,
                        vout: i.vout,
                        value: i.value,
                    })
                    .collect();
                let total = inputs
                    .iter()
                    .try_fold(0u64, |acc, i| acc.checked_add(i.value))
                    .ok_or(TreasuryError::Overflow)?;
                let amount = payment.amount as u64;
                let spend = amount
                    .checked_add(payment.btc_fee)
                    .ok_or(TreasuryError::Overflow)?;
                require!(total >= spend, TreasuryError::InsufficientFunds);
                let change = total - spend;
                let own_script = messages::p2wpkh_script(&wallet.btc_pubkey_hash);
                let recipient_script = &payment.recipient[..payment.recipient_len as usize];
                let mut outputs = Vec::with_capacity(2);
                outputs.push(BtcOutput {
                    value: amount,
                    script: recipient_script,
                });
                // Change below the dust limit is added to the fee, so the
                // fee can exceed the stated fee by at most the dust limit.
                if change >= BTC_DUST_SATS {
                    outputs.push(BtcOutput {
                        value: change,
                        script: &own_script,
                    });
                }
                for i in 0..n {
                    let p = messages::btc_p2wpkh_preimage(
                        &inputs,
                        &outputs,
                        i,
                        &wallet.btc_pubkey_hash,
                        &|parts: &[&[u8]]| solana_sha256_hasher::hashv(parts).to_bytes(),
                    );
                    messages_to_sign.push((p, SCHEME_ECDSA_DOUBLE_SHA256));
                }
                payment.btc_input_count = n as u8;
                for (i, input) in args.btc_inputs.iter().enumerate() {
                    payment.btc_inputs[i] = *input;
                }
                payment.btc_change = if change >= BTC_DUST_SATS { change } else { 0 };
            }
            _ => return err!(TreasuryError::WrongChain),
        }

        require!(
            ctx.remaining_accounts.len() == messages_to_sign.len(),
            TreasuryError::VoucherMismatch
        );

        let dwallet_ctx = DWalletContext {
            dwallet_program: ctx.accounts.dwallet_program.to_account_info(),
            cpi_authority: ctx.accounts.cpi_authority.to_account_info(),
            caller_program: ctx.accounts.program.to_account_info(),
            cpi_authority_bump: args.cpi_authority_bump,
        };
        let payment_key = payment.key();
        for (i, (message, scheme)) in messages_to_sign.iter().enumerate() {
            let index_byte = [i as u8];
            let (expected, bump) = Pubkey::find_program_address(
                &[b"voucher", payment_key.as_ref(), &index_byte],
                ctx.program_id,
            );
            let voucher = &ctx.remaining_accounts[i];
            require_keys_eq!(voucher.key(), expected, TreasuryError::VoucherMismatch);
            let bump_byte = [bump];
            let seeds: &[&[u8]] = &[b"voucher", payment_key.as_ref(), &index_byte, &bump_byte];
            let digest = solana_keccak_hasher::hash(message).to_bytes();
            dwallet_ctx.issue_signature_voucher(
                &ctx.accounts.coordinator.to_account_info(),
                voucher,
                &ctx.accounts.dwallet.to_account_info(),
                &ctx.accounts.payer.to_account_info(),
                &ctx.accounts.system_program.to_account_info(),
                digest,
                [0u8; 32],
                *scheme,
                None,
                Some(org.signer_request_key),
                Some(seeds),
            )?;
        }
        payment.voucher_count = messages_to_sign.len() as u8;
        payment.status = STATUS_SIGNING;
        emit!(PaymentSigning {
            org: payment.org,
            payment: payment_key,
            voucher_count: payment.voucher_count,
        });
        Ok(())
    }
}

// ── Helpers ──

fn push_member(org: &mut Org, init: &MemberInit) -> Result<()> {
    require!(
        (org.member_count as usize) < MAX_MEMBERS,
        TreasuryError::TooManyMembers
    );
    require!(init.role <= ROLE_AUDITOR, TreasuryError::InvalidRole);
    require!(
        member_index(org, &init.key).is_none(),
        TreasuryError::DuplicateMember
    );
    let slot = org.member_count as usize;
    org.members[slot] = Member {
        key: init.key,
        passkey: [0u8; 33],
        has_passkey: false,
        role: init.role,
        name: init.name,
    };
    org.member_count += 1;
    Ok(())
}

pub fn member_index(org: &Org, key: &Pubkey) -> Option<u8> {
    org.members
        .iter()
        .take(org.member_count as usize)
        .position(|m| m.key == *key)
        .map(|i| i as u8)
}

pub fn can_approve(role: u8) -> bool {
    role == ROLE_ADMIN || role == ROLE_APPROVER
}

fn require_admin(org: &Org, key: &Pubkey) -> Result<u8> {
    let i = member_index(org, key).ok_or(TreasuryError::UnknownMember)?;
    require!(
        org.members[i as usize].role == ROLE_ADMIN,
        TreasuryError::NotAllowedForRole
    );
    Ok(i)
}

fn require_approver(org: &Org, key: &Pubkey) -> Result<u8> {
    let i = member_index(org, key).ok_or(TreasuryError::UnknownMember)?;
    require!(
        can_approve(org.members[i as usize].role),
        TreasuryError::NotAllowedForRole
    );
    Ok(i)
}

fn bump_change(org: &mut Org) {
    org.change_count = org.change_count.saturating_add(1);
}

/// The challenge a passkey signs to approve or reject one payment.
pub fn decision_challenge(payment: &Pubkey, approve: bool) -> [u8; 32] {
    action_challenge(payment, if approve { b"approve:" } else { b"reject:" })
}

/// The challenge a passkey signs for one action on one payment.
pub fn action_challenge(payment: &Pubkey, action: &[u8]) -> [u8; 32] {
    solana_sha256_hasher::hashv(&[CHALLENGE_DOMAIN, action, payment.as_ref()]).to_bytes()
}

/// Fully approved: start the time lock, if any.
fn mark_ready(payment: &mut Payment, now: i64) -> Result<()> {
    payment.status = STATUS_READY;
    payment.release_at = now
        .checked_add(payment.delay_seconds as i64)
        .ok_or(TreasuryError::Overflow)?;
    Ok(())
}

fn record_cancel(org: &mut Org, payment: &mut Payment, payment_key: Pubkey, member_index: u8, via_passkey: bool) -> Result<()> {
    require!(payment.status == STATUS_READY, TreasuryError::NotCancellable);
    let role = org.members[member_index as usize].role;
    require!(can_approve(role), TreasuryError::NotAllowedForRole);
    payment.status = STATUS_CANCELLED;
    payment.cancelled_by = member_index;
    rules::return_spending(org, payment);
    emit!(PaymentCancelled {
        org: payment.org,
        payment: payment_key,
        by_member: member_index,
        via_passkey,
    });
    Ok(())
}

fn record_decision(
    org: &mut Org,
    payment: &mut Payment,
    payment_key: Pubkey,
    member_index: u8,
    approve: bool,
    via_passkey: bool,
) -> Result<()> {
    require!(!org.frozen, TreasuryError::Frozen);
    require!(
        payment.status == STATUS_NEEDS_APPROVAL,
        TreasuryError::NotAwaitingApproval
    );
    let role = org.members[member_index as usize].role;
    require!(can_approve(role), TreasuryError::NotAllowedForRole);
    let bit = 1u16 << member_index;
    require!(
        (payment.approvals | payment.rejections) & bit == 0,
        TreasuryError::AlreadyDecided
    );
    if approve {
        payment.approvals |= bit;
        if payment.approvals.count_ones() >= payment.approvals_needed as u32 {
            mark_ready(payment, Clock::get()?.unix_timestamp)?;
        }
    } else {
        payment.rejections |= bit;
        // Rejected once the approvals still possible cannot reach the number
        // needed.
        let approvers = rules::approver_count(org) as u32;
        let possible = approvers.saturating_sub(payment.rejections.count_ones());
        if possible < payment.approvals_needed as u32 {
            payment.status = STATUS_REJECTED;
            rules::return_spending(org, payment);
        }
    }
    emit!(PaymentDecided {
        org: payment.org,
        payment: payment_key,
        by_member: member_index,
        approve,
        via_passkey,
        approvals: payment.approvals.count_ones() as u8,
        approvals_needed: payment.approvals_needed,
        status: payment.status,
        release_at: payment.release_at,
    });
    Ok(())
}

/// Whether an address has the right shape for its chain. Bitcoin addresses
/// are output scripts: P2WPKH (22 bytes) or P2TR (34 bytes).
fn address_len_ok(chain: u8, len: usize, address: &[u8; ADDRESS_LEN]) -> bool {
    match chain {
        CHAIN_SOLANA => len == 32,
        CHAIN_ETHEREUM => len == 20,
        CHAIN_BITCOIN => {
            (len == 22 && address[0] == 0x00 && address[1] == 0x14)
                || (len == 34 && address[0] == 0x51 && address[1] == 0x20)
        }
        _ => false,
    }
}

/// RIPEMD-160 of SHA-256: a Bitcoin key hash.
fn hash160(public_key: &[u8; 33]) -> [u8; 20] {
    use ripemd::{Digest, Ripemd160};
    let sha = solana_sha256_hasher::hash(public_key).to_bytes();
    let mut out = [0u8; 20];
    out.copy_from_slice(&Ripemd160::digest(sha));
    out
}

// ── Accounts ──

#[derive(Accounts)]
#[instruction(org_key: Pubkey)]
pub struct CreateOrg<'info> {
    #[account(
        init,
        payer = payer,
        space = 8 + Org::INIT_SPACE,
        seeds = [b"org", org_key.as_ref()],
        bump,
    )]
    pub org: Box<Account<'info, Org>>,
    pub creator: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminAction<'info> {
    #[account(mut)]
    pub org: Box<Account<'info, Org>>,
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct RegisterWallet<'info> {
    pub org: Box<Account<'info, Org>>,
    #[account(
        init,
        payer = payer,
        space = 8 + OrgWallet::INIT_SPACE,
        seeds = [b"wallet", dwallet.key().as_ref()],
        bump,
    )]
    pub wallet: Account<'info, OrgWallet>,
    /// CHECK: a dWallet account of the ika program; its fields are checked
    /// in the handler.
    #[account(owner = IKA_PROGRAM_ID @ TreasuryError::InvalidDWallet)]
    pub dwallet: UncheckedAccount<'info>,
    /// The dWallet's current owner.
    pub dwallet_owner: Signer<'info>,
    pub admin: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ProposePayment<'info> {
    #[account(mut)]
    pub org: Box<Account<'info, Org>>,
    #[account(has_one = org @ TreasuryError::WrongOrg)]
    pub wallet: Account<'info, OrgWallet>,
    #[account(
        init,
        payer = payer,
        space = 8 + Payment::INIT_SPACE,
        seeds = [b"payment", org.key().as_ref(), org.payment_count.to_le_bytes().as_ref()],
        bump,
    )]
    pub payment: Box<Account<'info, Payment>>,
    pub proposer: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DecideWithKey<'info> {
    #[account(mut)]
    pub org: Box<Account<'info, Org>>,
    #[account(mut, has_one = org @ TreasuryError::WrongOrg)]
    pub payment: Box<Account<'info, Payment>>,
    pub member: Signer<'info>,
}

#[derive(Accounts)]
pub struct DecideWithPasskey<'info> {
    #[account(mut)]
    pub org: Box<Account<'info, Org>>,
    #[account(mut, has_one = org @ TreasuryError::WrongOrg)]
    pub payment: Box<Account<'info, Payment>>,
    /// CHECK: the instructions sysvar, checked by address.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ExecutePayment<'info> {
    pub org: Box<Account<'info, Org>>,
    #[account(mut, has_one = org @ TreasuryError::WrongOrg)]
    pub wallet: Account<'info, OrgWallet>,
    #[account(
        mut,
        has_one = org @ TreasuryError::WrongOrg,
        has_one = wallet @ TreasuryError::WrongWallet,
    )]
    pub payment: Box<Account<'info, Payment>>,
    /// CHECK: must be the wallet's own dWallet, never one the caller picks:
    /// this program's CPI authority owns every organization's dWallets.
    #[account(address = wallet.dwallet @ TreasuryError::WrongWallet)]
    pub dwallet: UncheckedAccount<'info>,
    /// CHECK: the ika program's dWallet coordinator, checked by the ika program.
    pub coordinator: UncheckedAccount<'info>,
    /// CHECK: this program's executable account, for the CPI authority check.
    #[account(address = crate::ID)]
    pub program: UncheckedAccount<'info>,
    /// CHECK: this program's CPI authority, checked by the ika program.
    pub cpi_authority: UncheckedAccount<'info>,
    /// CHECK: the ika program; `DWalletContext` refuses any other.
    pub dwallet_program: UncheckedAccount<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

// ── Arguments ──

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct MemberInit {
    pub key: Pubkey,
    pub role: u8,
    pub name: [u8; NAME_LEN],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ProposeArgs {
    pub chain: u8,
    pub recipient: Vec<u8>,
    pub amount: u128,
    pub memo: [u8; NAME_LEN],
    pub eth_chain_id: u64,
    pub eth_max_priority_fee_per_gas: u64,
    pub eth_max_fee_per_gas: u64,
    pub eth_gas_limit: u64,
    pub btc_fee: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct ExecuteArgs {
    pub cpi_authority_bump: u8,
    pub solana_blockhash: [u8; 32],
    pub btc_inputs: Vec<BtcInputArg>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct BtcInputArg {
    pub txid: [u8; 32],
    pub vout: u32,
    pub value: u64,
}

// ── State ──

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace)]
pub struct Member {
    pub key: Pubkey,
    pub passkey: [u8; 33],
    pub has_passkey: bool,
    pub role: u8,
    pub name: [u8; NAME_LEN],
}

/// One rule. `kind` says when it matches; `outcome` says what happens.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct Rule {
    /// 0 = amount above a limit, 1 = recipient not on the approved list,
    /// 2 = every payment.
    pub kind: u8,
    /// Which chains the rule covers: bit 0 Solana, bit 1 Ethereum, bit 2
    /// Bitcoin.
    pub chains: u8,
    /// 0 = allow, 1 = needs approval, 2 = block, 3 = time lock, 4 = spending
    /// limit.
    pub outcome: u8,
    /// For "needs approval": how many approvals. For a single-payment limit
    /// or a spending limit: who it is for, 0 for everyone or a member's
    /// index plus one.
    pub approvals: u8,
    /// For "time lock": how long a payment waits after its last approval.
    /// For a single-payment limit or a spending limit: 1 when its amounts
    /// are in millionths of a dollar, 0 when they are in the coin's units.
    pub delay_seconds: u32,
    /// For "spending limit": the length of a period, or 1, 2 or 3 for a
    /// calendar day, week or month in UTC.
    pub period_seconds: u32,
    /// For "amount above": the limit per chain, in lamports, wei and
    /// satoshis. For "spending limit": the most that can be spent per period.
    pub limits: [u128; 3],
    pub name: [u8; NAME_LEN],
}

/// The running total of one spending limit, per chain. A period starts with
/// the first payment counted in it.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct SpendingWindow {
    /// When the current period started: at its first payment, or at the
    /// start of the calendar period.
    pub started_at: [i64; 3],
    /// What the period has counted so far. Zero means no period is running.
    pub spent: [u128; 3],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace)]
pub struct Recipient {
    pub chain: u8,
    pub len: u8,
    pub address: [u8; ADDRESS_LEN],
    pub name: [u8; NAME_LEN],
}

impl Default for Member {
    fn default() -> Self {
        Self {
            key: Pubkey::default(),
            passkey: [0u8; 33],
            has_passkey: false,
            role: 0,
            name: [0u8; NAME_LEN],
        }
    }
}

impl Default for Recipient {
    fn default() -> Self {
        Self {
            chain: 0,
            len: 0,
            address: [0u8; ADDRESS_LEN],
            name: [0u8; NAME_LEN],
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct Org {
    pub org_key: Pubkey,
    pub bump: u8,
    pub name: [u8; NAME_LEN],
    /// The ika request key every voucher names: the key that may ask the
    /// network to sign. The console's backend holds it.
    pub signer_request_key: [u8; 32],
    pub frozen: bool,
    /// What happens when no rule matches.
    pub default_outcome: u8,
    pub payment_count: u64,
    /// Counts every change to members, rules, recipients and the freeze.
    pub change_count: u64,
    pub member_count: u8,
    pub members: [Member; MAX_MEMBERS],
    pub rule_count: u8,
    pub rules: [Rule; MAX_RULES],
    pub recipient_count: u8,
    pub recipients: [Recipient; MAX_RECIPIENTS],
    /// Counts every save of the rules.
    pub rules_version: u64,
    /// The running total of each spending limit, by rule index.
    pub spending: [SpendingWindow; MAX_RULES],
}

pub const WALLET_KIND_SOLANA: u8 = 0;
/// One secp256k1 dWallet serves both Ethereum and Bitcoin.
pub const WALLET_KIND_SECP256K1: u8 = 1;

#[account]
#[derive(InitSpace)]
pub struct OrgWallet {
    pub org: Pubkey,
    pub dwallet: Pubkey,
    pub bump: u8,
    pub kind: u8,
    pub public_key: [u8; 33],
    /// The next Ethereum nonce. The program assigns nonces, so two payments
    /// can never be signed with the same one.
    pub eth_nonce: u64,
    pub btc_pubkey_hash: [u8; 20],
}

#[account]
#[derive(InitSpace)]
pub struct Payment {
    pub org: Pubkey,
    pub wallet: Pubkey,
    pub index: u64,
    pub bump: u8,
    pub chain: u8,
    pub recipient_len: u8,
    pub recipient: [u8; ADDRESS_LEN],
    pub amount: u128,
    pub memo: [u8; NAME_LEN],
    pub proposer: u8,
    pub created_at: i64,
    pub status: u8,
    /// The rule that decided, or 255 when no rule matched, or 254 when the
    /// organization was frozen.
    pub rule_index: u8,
    pub rule_name: [u8; NAME_LEN],
    pub approvals_needed: u8,
    /// One bit per member index.
    pub approvals: u16,
    pub rejections: u16,
    pub eth_chain_id: u64,
    pub eth_max_priority_fee_per_gas: u64,
    pub eth_max_fee_per_gas: u64,
    pub eth_gas_limit: u64,
    pub eth_nonce: u64,
    pub btc_fee: u64,
    pub btc_change: u64,
    pub btc_input_count: u8,
    pub btc_inputs: [BtcInputArg; MAX_BTC_INPUTS],
    pub solana_blockhash: [u8; 32],
    pub voucher_count: u8,
    /// The time lock that applies, if any (255 when none).
    pub delay_rule_index: u8,
    pub delay_rule_name: [u8; NAME_LEN],
    pub delay_seconds: u32,
    /// When the payment may be sent: set when it is fully approved. 0 before.
    pub release_at: i64,
    /// Who cancelled it, when cancelled.
    pub cancelled_by: u8,
    /// The spending limits this payment is counted under: one bit per rule.
    pub spend_mask: u8,
    /// The organization's `rules_version` when the payment was requested.
    pub rules_version: u64,
    /// When a spending limit blocked it: how much was left in the period,
    /// and when the period ends (0 when no period was running, -1 when a
    /// limit in dollars blocked it for want of a recent price). For a payment
    /// counted under a limit in dollars: its worth at the request, in
    /// millionths of a dollar.
    pub limit_left: u128,
    pub limit_resets_at: i64,
}

// ── Events: the history ──

#[event]
pub struct OrgCreated {
    pub org: Pubkey,
    pub by: Pubkey,
    pub member_count: u8,
}

#[event]
pub struct MemberAdded {
    pub org: Pubkey,
    pub by_member: u8,
    pub member_index: u8,
    pub key: Pubkey,
    pub role: u8,
    pub name: [u8; NAME_LEN],
}

#[event]
pub struct MemberPasskeySet {
    pub org: Pubkey,
    pub by_member: u8,
    pub member_index: u8,
}

#[event]
pub struct RulesChanged {
    pub org: Pubkey,
    pub by_member: u8,
    pub rule_count: u8,
    pub rules: Vec<Rule>,
    pub change: u64,
}

#[event]
pub struct RecipientsChanged {
    pub org: Pubkey,
    pub by_member: u8,
    pub recipients: Vec<Recipient>,
    pub change: u64,
}

#[event]
pub struct FreezeChanged {
    pub org: Pubkey,
    pub by_member: u8,
    pub frozen: bool,
}

#[event]
pub struct WalletRegistered {
    pub org: Pubkey,
    pub by_member: u8,
    pub wallet: Pubkey,
    pub dwallet: Pubkey,
    pub kind: u8,
}

#[event]
pub struct PaymentProposed {
    pub org: Pubkey,
    pub payment: Pubkey,
    pub index: u64,
    pub by_member: u8,
    pub chain: u8,
    pub recipient: Vec<u8>,
    pub amount: u128,
    pub status: u8,
    pub rule_index: u8,
    pub rule_name: [u8; NAME_LEN],
    pub approvals_needed: u8,
    pub delay_seconds: u32,
    pub delay_rule_name: [u8; NAME_LEN],
    /// When it may be sent, if it was allowed at once; else 0.
    pub release_at: i64,
}

#[event]
pub struct PaymentDecided {
    pub org: Pubkey,
    pub payment: Pubkey,
    pub by_member: u8,
    pub approve: bool,
    pub via_passkey: bool,
    pub approvals: u8,
    pub approvals_needed: u8,
    pub status: u8,
    /// When it may be sent, once fully approved; else 0.
    pub release_at: i64,
}

#[event]
pub struct PaymentCancelled {
    pub org: Pubkey,
    pub payment: Pubkey,
    pub by_member: u8,
    pub via_passkey: bool,
}

#[event]
pub struct PaymentSigning {
    pub org: Pubkey,
    pub payment: Pubkey,
    pub voucher_count: u8,
}

// ── Errors ──

#[error_code]
pub enum TreasuryError {
    #[msg("Too many members (at most 8)")]
    TooManyMembers,
    #[msg("The creator must be an admin in the member list")]
    CreatorNotAdmin,
    #[msg("Unknown member")]
    UnknownMember,
    #[msg("This member's role does not allow this")]
    NotAllowedForRole,
    #[msg("Invalid role")]
    InvalidRole,
    #[msg("Member already exists")]
    DuplicateMember,
    #[msg("Invalid passkey")]
    InvalidPasskey,
    #[msg("Too many rules (at most 8)")]
    TooManyRules,
    #[msg("Invalid rule")]
    InvalidRule,
    #[msg("Too many approved recipients (at most 16)")]
    TooManyRecipients,
    #[msg("Invalid recipient address")]
    InvalidRecipient,
    #[msg("Not a valid ika dWallet account")]
    InvalidDWallet,
    #[msg("The signer is not the dWallet's current owner")]
    NotDWalletOwner,
    #[msg("Unsupported dWallet curve")]
    UnsupportedCurve,
    #[msg("The wallet does not support this chain")]
    WrongChain,
    #[msg("Invalid amount")]
    InvalidAmount,
    #[msg("The network fee is above the cap")]
    FeeTooHigh,
    #[msg("Account belongs to another organization")]
    WrongOrg,
    #[msg("Account belongs to another wallet")]
    WrongWallet,
    #[msg("Payments are frozen")]
    Frozen,
    #[msg("The payment is not waiting for approval")]
    NotAwaitingApproval,
    #[msg("This member already decided")]
    AlreadyDecided,
    #[msg("The payment is not ready to sign")]
    NotReady,
    #[msg("Invalid Bitcoin inputs")]
    InvalidInputs,
    #[msg("The inputs do not cover the amount and the fee")]
    InsufficientFunds,
    #[msg("Voucher account mismatch")]
    VoucherMismatch,
    #[msg("No passkey signature check before this instruction")]
    MissingPasskeySignature,
    #[msg("The passkey is not this member's")]
    PasskeyMismatch,
    #[msg("The passkey signed a different request")]
    ChallengeMismatch,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("This is not a verified Pyth price for this coin")]
    NotAPythPrice,
    #[msg("A limit in dollars needs a recent price")]
    NoRecentPrice,
    #[msg("The payment's time lock has not ended")]
    TimeLocked,
    #[msg("Only an approved payment that has not been sent can be cancelled")]
    NotCancellable,
}
