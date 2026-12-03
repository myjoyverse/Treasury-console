//! Rule evaluation: the rules are checked in order, and the first rule that
//! matches decides. Time locks and spending limits apply on top of that.

use anchor_lang::prelude::*;

use crate::{can_approve, Org, Payment, Rule, TreasuryError, ADDRESS_LEN, MAX_RULES, NAME_LEN};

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

/// A spending limit: at most `limits[chain]` per period of `period_seconds`,
/// counted over every payment on that chain. Like time locks, spending
/// limits do not take part in "first rule decides": each one applies to every
/// payment the other rules did not block.
pub const OUTCOME_SPENDING_LIMIT: u8 = 4;

/// The shortest and longest spending period: one minute to thirty days.
pub const MIN_PERIOD_SECONDS: u32 = 60;
pub const MAX_PERIOD_SECONDS: u32 = 30 * 24 * 60 * 60;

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
    require!(rule.outcome <= OUTCOME_SPENDING_LIMIT, TreasuryError::InvalidRule);
    if rule.outcome == OUTCOME_TIME_LOCK {
        require!(
            rule.delay_seconds >= MIN_DELAY_SECONDS && rule.delay_seconds <= MAX_DELAY_SECONDS,
            TreasuryError::InvalidRule
        );
    } else {
        require!(rule.delay_seconds == 0, TreasuryError::InvalidRule);
    }
    require!(rule.chains != 0 && rule.chains < 8, TreasuryError::InvalidRule);
    if rule.outcome == OUTCOME_SPENDING_LIMIT {
        require!(rule.kind == KIND_EVERY_PAYMENT, TreasuryError::InvalidRule);
        require!(
            rule.period_seconds >= MIN_PERIOD_SECONDS && rule.period_seconds <= MAX_PERIOD_SECONDS,
            TreasuryError::InvalidRule
        );
        for chain in 0..3usize {
            if rule.chains & (1u8 << chain) != 0 {
                require!(rule.limits[chain] > 0, TreasuryError::InvalidRule);
            }
        }
    } else {
        require!(rule.period_seconds == 0, TreasuryError::InvalidRule);
    }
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
        if rule.outcome >= OUTCOME_TIME_LOCK {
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

// ── Spending limits ──

/// A spending limit that a payment would break.
pub struct OverLimit {
    pub rule_index: u8,
    pub rule_name: [u8; NAME_LEN],
    /// How much can still be spent in the current period.
    pub left: u128,
    /// When the current period ends; 0 when no period is running.
    pub resets_at: i64,
}

fn covers(rule: &Rule, chain: u8) -> bool {
    rule.outcome == OUTCOME_SPENDING_LIMIT && rule.chains & (1u8 << chain) != 0
}

/// When the rule's running period on this chain ends, or 0 if none is running.
fn period_end(org: &Org, index: usize, chain: usize, now: i64) -> i64 {
    // Nothing spent means no period is running: the next payment starts one.
    if org.spending[index].spent[chain] == 0 {
        return 0;
    }
    let end = org.spending[index].started_at[chain].saturating_add(org.rules[index].period_seconds as i64);
    if now < end {
        end
    } else {
        0
    }
}

/// The first spending limit this payment would break, if any. Changes nothing.
pub fn over_limit(org: &Org, chain: u8, amount: u128, now: i64) -> Option<OverLimit> {
    let c = chain as usize;
    for (i, rule) in org.rules.iter().take(org.rule_count as usize).enumerate() {
        if !covers(rule, chain) {
            continue;
        }
        let end = period_end(org, i, c, now);
        let spent = if end == 0 { 0 } else { org.spending[i].spent[c] };
        let left = rule.limits[c].saturating_sub(spent);
        if amount > left {
            return Some(OverLimit { rule_index: i as u8, rule_name: rule.name, left, resets_at: end });
        }
    }
    None
}

/// Count a payment toward every spending limit that covers it. Returns one
/// bit per rule it was counted under.
pub fn count_spending(org: &mut Org, chain: u8, amount: u128, now: i64) -> Result<u8> {
    let c = chain as usize;
    let mut mask = 0u8;
    for i in 0..(org.rule_count as usize).min(MAX_RULES) {
        if !covers(&org.rules[i], chain) {
            continue;
        }
        if period_end(org, i, c, now) == 0 {
            // A new period starts with this payment.
            org.spending[i].started_at[c] = now;
            org.spending[i].spent[c] = 0;
        }
        org.spending[i].spent[c] = org.spending[i].spent[c]
            .checked_add(amount)
            .ok_or(TreasuryError::Overflow)?;
        mask |= 1u8 << i;
    }
    Ok(mask)
}

/// Give a payment's amount back to the limits it was counted under: when it
/// is rejected or cancelled. Nothing is given back if the rules changed
/// since, or if the period it was counted in has been replaced by a new one.
pub fn return_spending(org: &mut Org, payment: &mut Payment) {
    if payment.spend_mask != 0 && payment.rules_version == org.rules_version {
        let c = payment.chain as usize;
        for i in 0..MAX_RULES {
            if payment.spend_mask & (1u8 << i) == 0 {
                continue;
            }
            let window = &mut org.spending[i];
            if window.started_at[c] <= payment.created_at {
                window.spent[c] = window.spent[c].saturating_sub(payment.amount);
            }
        }
    }
    payment.spend_mask = 0;
}
