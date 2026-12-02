//! Rule evaluation: the rules are checked in order, and the first rule that
//! matches decides.

use anchor_lang::prelude::*;

use crate::{can_approve, Org, Rule, TreasuryError, ADDRESS_LEN, NAME_LEN};

pub const KIND_AMOUNT_ABOVE: u8 = 0;
pub const KIND_RECIPIENT_NOT_APPROVED: u8 = 1;
pub const KIND_EVERY_PAYMENT: u8 = 2;

pub const OUTCOME_ALLOW: u8 = 0;
pub const OUTCOME_NEEDS_APPROVAL: u8 = 1;
pub const OUTCOME_BLOCK: u8 = 2;
/// A time lock: the payment waits `delay_seconds` after its last approval.
/// Time locks do not take part in "first rule decides"; every matching time
/// lock applies, and the longest wait wins.
pub const OUTCOME_TIME_LOCK: u8 = 3;

/// The shortest and longest time lock: one minute to seven days.
pub const MIN_DELAY_SECONDS: u32 = 60;
pub const MAX_DELAY_SECONDS: u32 = 7 * 24 * 60 * 60;

/// `rule_index` when no rule matched.
pub const NO_RULE: u8 = 255;
/// `rule_index` when the organization was frozen.
pub const FROZEN_RULE: u8 = 254;

pub struct Decision {
    pub outcome: u8,
    pub rule_index: u8,
    pub rule_name: [u8; NAME_LEN],
    pub approvals_needed: u8,
}

fn name(text: &[u8]) -> [u8; NAME_LEN] {
    let mut out = [0u8; NAME_LEN];
    let n = text.len().min(NAME_LEN);
    out[..n].copy_from_slice(&text[..n]);
    out
}

/// The number of members who can approve: admins and approvers.
pub fn approver_count(org: &Org) -> u8 {
    org.members
        .iter()
        .take(org.member_count as usize)
        .filter(|m| can_approve(m.role))
        .count() as u8
}

pub fn validate(rule: &Rule, approvers: u8) -> Result<()> {
    require!(rule.kind <= KIND_EVERY_PAYMENT, TreasuryError::InvalidRule);
    require!(rule.outcome <= OUTCOME_TIME_LOCK, TreasuryError::InvalidRule);
    if rule.outcome == OUTCOME_TIME_LOCK {
        require!(
            rule.delay_seconds >= MIN_DELAY_SECONDS && rule.delay_seconds <= MAX_DELAY_SECONDS,
            TreasuryError::InvalidRule
        );
    } else {
        require!(rule.delay_seconds == 0, TreasuryError::InvalidRule);
    }
    require!(rule.chains != 0 && rule.chains < 8, TreasuryError::InvalidRule);
    if rule.outcome == OUTCOME_NEEDS_APPROVAL {
        require!(
            rule.approvals >= 1 && rule.approvals <= approvers,
            TreasuryError::InvalidRule
        );
    }
    Ok(())
}

fn is_approved_recipient(org: &Org, chain: u8, recipient: &[u8; ADDRESS_LEN], len: usize) -> bool {
    org.recipients
        .iter()
        .take(org.recipient_count as usize)
        .any(|r| r.chain == chain && r.len as usize == len && r.address[..len] == recipient[..len])
}

fn matches(org: &Org, rule: &Rule, chain: u8, recipient: &[u8; ADDRESS_LEN], len: usize, amount: u128) -> bool {
    if rule.chains & (1u8 << chain) == 0 {
        return false;
    }
    match rule.kind {
        KIND_AMOUNT_ABOVE => amount > rule.limits[chain as usize],
        KIND_RECIPIENT_NOT_APPROVED => !is_approved_recipient(org, chain, recipient, len),
        KIND_EVERY_PAYMENT => true,
        _ => false,
    }
}

pub fn evaluate(org: &Org, chain: u8, recipient: &[u8; ADDRESS_LEN], len: usize, amount: u128) -> Decision {
    if org.frozen {
        return Decision {
            outcome: OUTCOME_BLOCK,
            rule_index: FROZEN_RULE,
            rule_name: name(b"Payments are frozen"),
            approvals_needed: 0,
        };
    }
    for (i, rule) in org.rules.iter().take(org.rule_count as usize).enumerate() {
        if rule.outcome == OUTCOME_TIME_LOCK {
            continue;
        }
        if matches(org, rule, chain, recipient, len, amount) {
            return Decision {
                outcome: rule.outcome,
                rule_index: i as u8,
                rule_name: rule.name,
                approvals_needed: if rule.outcome == OUTCOME_NEEDS_APPROVAL {
                    rule.approvals
                } else {
                    0
                },
            };
        }
    }
    Decision {
        outcome: org.default_outcome,
        rule_index: NO_RULE,
        rule_name: name(b"No rule matched"),
        approvals_needed: 0,
    }
}

pub struct TimeLock {
    pub delay_seconds: u32,
    pub rule_index: u8,
    pub rule_name: [u8; NAME_LEN],
}

/// The longest time lock that applies to this payment, if any.
pub fn time_lock(org: &Org, chain: u8, recipient: &[u8; ADDRESS_LEN], len: usize, amount: u128) -> Option<TimeLock> {
    let mut best: Option<TimeLock> = None;
    for (i, rule) in org.rules.iter().take(org.rule_count as usize).enumerate() {
        if rule.outcome != OUTCOME_TIME_LOCK || !matches(org, rule, chain, recipient, len, amount) {
            continue;
        }
        if best.as_ref().map_or(true, |b| rule.delay_seconds > b.delay_seconds) {
            best = Some(TimeLock { delay_seconds: rule.delay_seconds, rule_index: i as u8, rule_name: rule.name });
        }
    }
    best
}
