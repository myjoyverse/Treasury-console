//! Rule evaluation: the rules are checked in order, and the first rule that
//! matches decides. Time locks and spending limits apply on top of that.

use anchor_lang::prelude::*;

use crate::{can_approve, Org, Payment, Rule, TreasuryError, ADDRESS_LEN, MAX_RULES, NAME_LEN, ROLE_AUDITOR};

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

/// Calendar periods. A `period_seconds` below the shortest length is not a
/// length: it names a calendar period, counted in UTC. A calendar week
/// starts on Monday.
pub const PERIOD_CALENDAR_DAY: u32 = 1;
pub const PERIOD_CALENDAR_WEEK: u32 = 2;
pub const PERIOD_CALENDAR_MONTH: u32 = 3;

const DAY: i64 = 86_400;

/// Days since 1970-01-01 to (year, month), in the proleptic Gregorian calendar.
fn year_month(days: i64) -> (i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    (year, month)
}

/// The first day of a month, in days since 1970-01-01.
fn first_of_month(year: i64, month: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// When the period that contains `now` started: `now` itself for a period of
/// fixed length, which starts with its first payment.
pub fn period_start(period_seconds: u32, now: i64) -> i64 {
    let day = now.div_euclid(DAY);
    match period_seconds {
        PERIOD_CALENDAR_DAY => day * DAY,
        // 1970-01-01 was a Thursday: three days after a Monday.
        PERIOD_CALENDAR_WEEK => (day - (day + 3).rem_euclid(7)) * DAY,
        PERIOD_CALENDAR_MONTH => {
            let (year, month) = year_month(day);
            first_of_month(year, month) * DAY
        }
        _ => now,
    }
}

/// When a period that started at `start` ends.
pub fn period_end_from(period_seconds: u32, start: i64) -> i64 {
    match period_seconds {
        PERIOD_CALENDAR_DAY => start.saturating_add(DAY),
        PERIOD_CALENDAR_WEEK => start.saturating_add(7 * DAY),
        PERIOD_CALENDAR_MONTH => {
            let (year, month) = year_month(start.div_euclid(DAY));
            let (year, month) = if month == 12 { (year + 1, 1) } else { (year, month + 1) };
            first_of_month(year, month) * DAY
        }
        seconds => start.saturating_add(seconds as i64),
    }
}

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
    /// A limit in dollars blocked the payment because there was no price
    /// recent enough to value it.
    pub no_price: bool,
}

/// A limit in dollars keeps this in `delay_seconds`, which limits do not
/// otherwise use. Its `limits` are then in millionths of a dollar.
pub const UNIT_DOLLARS: u32 = 1;

/// `limit_resets_at` on a payment that a dollar limit blocked for want of a
/// recent price.
pub const NO_PRICE: i64 = -1;

/// What a payment is worth: in its coin's smallest unit, and in millionths
/// of a dollar when there is a recent price for the coin.
#[derive(Clone, Copy)]
pub struct Worth {
    pub amount: u128,
    pub dollars: Option<u128>,
}

/// Whether a limit is in dollars.
pub fn in_dollars(rule: &Rule) -> bool {
    is_limit(rule) && rule.delay_seconds == UNIT_DOLLARS
}

/// The payment's worth in the unit the rule counts in; None when the rule
/// is in dollars and there is no recent price.
fn worth_for(rule: &Rule, worth: &Worth) -> Option<u128> {
    if in_dollars(rule) {
        worth.dollars
    } else {
        Some(worth.amount)
    }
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

/// Whether a rule is a limit: a single-payment limit or a spending limit.
/// A limit can be personal: it then applies only to payments one member
/// requests.
fn is_limit(rule: &Rule) -> bool {
    rule.outcome == OUTCOME_SPENDING_LIMIT || (rule.outcome == OUTCOME_BLOCK && rule.kind == KIND_AMOUNT_ABOVE)
}

/// The member a personal limit is for. A limit keeps this in `approvals`,
/// which it does not otherwise use: 0 means everyone, and n means the member
/// at index n - 1.
pub fn limit_member(rule: &Rule) -> Option<u8> {
    if is_limit(rule) && rule.approvals > 0 {
        Some(rule.approvals - 1)
    } else {
        None
    }
}

/// Whether a rule applies to payments this member requests.
fn applies_to(rule: &Rule, proposer: u8) -> bool {
    limit_member(rule).map_or(true, |member| member == proposer)
}

pub fn validate(org: &Org, rule: &Rule, approvers: u8) -> Result<()> {
    require!(rule.kind <= KIND_EVERY_PAYMENT, TreasuryError::InvalidRule);
    require!(rule.outcome <= OUTCOME_SPENDING_LIMIT, TreasuryError::InvalidRule);
    if rule.outcome == OUTCOME_TIME_LOCK {
        require!(
            rule.delay_seconds >= MIN_DELAY_SECONDS && rule.delay_seconds <= MAX_DELAY_SECONDS,
            TreasuryError::InvalidRule
        );
    } else if is_limit(rule) {
        require!(rule.delay_seconds == 0 || rule.delay_seconds == UNIT_DOLLARS, TreasuryError::InvalidRule);
    } else {
        require!(rule.delay_seconds == 0, TreasuryError::InvalidRule);
    }
    require!(rule.chains != 0 && rule.chains < 8, TreasuryError::InvalidRule);
    if rule.outcome == OUTCOME_SPENDING_LIMIT {
        require!(rule.kind == KIND_EVERY_PAYMENT, TreasuryError::InvalidRule);
        let calendar = rule.period_seconds >= PERIOD_CALENDAR_DAY && rule.period_seconds <= PERIOD_CALENDAR_MONTH;
        require!(
            calendar || (rule.period_seconds >= MIN_PERIOD_SECONDS && rule.period_seconds <= MAX_PERIOD_SECONDS),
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
    } else if let Some(member) = limit_member(rule) {
        // A personal limit names a member who can request payments.
        require!(member < org.member_count, TreasuryError::InvalidRule);
        require!(org.members[member as usize].role != ROLE_AUDITOR, TreasuryError::InvalidRule);
    } else {
        require!(rule.approvals == 0, TreasuryError::InvalidRule);
    }
    Ok(())
}

fn is_approved_recipient(org: &Org, chain: u8, recipient: &[u8; ADDRESS_LEN], len: usize) -> bool {
    org.recipients
        .iter()
        .take(org.recipient_count as usize)
        .any(|r| r.chain == chain && r.len as usize == len && r.address[..len] == recipient[..len])
}

fn matches(org: &Org, rule: &Rule, proposer: u8, chain: u8, recipient: &[u8; ADDRESS_LEN], len: usize, worth: &Worth) -> bool {
    if rule.chains & (1u8 << chain) == 0 || !applies_to(rule, proposer) {
        return false;
    }
    match rule.kind {
        // A dollar limit with no recent price stops the payment: it cannot
        // tell that the payment is under the limit.
        KIND_AMOUNT_ABOVE => worth_for(rule, worth).map_or(true, |w| w > rule.limits[chain as usize]),
        KIND_RECIPIENT_NOT_APPROVED => !is_approved_recipient(org, chain, recipient, len),
        KIND_EVERY_PAYMENT => true,
        _ => false,
    }
}

pub fn evaluate(org: &Org, proposer: u8, chain: u8, recipient: &[u8; ADDRESS_LEN], len: usize, worth: &Worth) -> Decision {
    if org.frozen {
        return Decision {
            outcome: OUTCOME_BLOCK,
            rule_index: FROZEN_RULE,
            rule_name: name(b"Payments are frozen"),
            approvals_needed: 0,
            no_price: false,
        };
    }
    for (i, rule) in org.rules.iter().take(org.rule_count as usize).enumerate() {
        if rule.outcome >= OUTCOME_TIME_LOCK {
            continue;
        }
        if matches(org, rule, proposer, chain, recipient, len, worth) {
            return Decision {
                outcome: rule.outcome,
                rule_index: i as u8,
                rule_name: rule.name,
                approvals_needed: if rule.outcome == OUTCOME_NEEDS_APPROVAL {
                    rule.approvals
                } else {
                    0
                },
                no_price: rule.kind == KIND_AMOUNT_ABOVE && worth_for(rule, worth).is_none(),
            };
        }
    }
    Decision {
        outcome: org.default_outcome,
        rule_index: NO_RULE,
        rule_name: name(b"No rule matched"),
        approvals_needed: 0,
        no_price: false,
    }
}

pub struct TimeLock {
    pub delay_seconds: u32,
    pub rule_index: u8,
    pub rule_name: [u8; NAME_LEN],
}

/// The longest time lock that applies to this payment, if any.
pub fn time_lock(org: &Org, proposer: u8, chain: u8, recipient: &[u8; ADDRESS_LEN], len: usize, worth: &Worth) -> Option<TimeLock> {
    let mut best: Option<TimeLock> = None;
    for (i, rule) in org.rules.iter().take(org.rule_count as usize).enumerate() {
        if rule.outcome != OUTCOME_TIME_LOCK || !matches(org, rule, proposer, chain, recipient, len, worth) {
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
    /// How much can still be spent in the current period, in the rule's unit.
    pub left: u128,
    /// When the current period ends; 0 when no period is running, and
    /// `NO_PRICE` when a dollar limit had no recent price.
    pub resets_at: i64,
}

fn covers(rule: &Rule, proposer: u8, chain: u8) -> bool {
    rule.outcome == OUTCOME_SPENDING_LIMIT && rule.chains & (1u8 << chain) != 0 && applies_to(rule, proposer)
}

/// When the rule's running period on this chain ends, or 0 if none is running.
fn period_end(org: &Org, index: usize, chain: usize, now: i64) -> i64 {
    // Nothing spent means no period is running: the next payment starts one.
    if org.spending[index].spent[chain] == 0 {
        return 0;
    }
    let end = period_end_from(org.rules[index].period_seconds, org.spending[index].started_at[chain]);
    if now < end {
        end
    } else {
        0
    }
}

/// The first spending limit this payment would break, if any. Changes nothing.
pub fn over_limit(org: &Org, proposer: u8, chain: u8, worth: &Worth, now: i64) -> Option<OverLimit> {
    let c = chain as usize;
    for (i, rule) in org.rules.iter().take(org.rule_count as usize).enumerate() {
        if !covers(rule, proposer, chain) {
            continue;
        }
        let Some(amount) = worth_for(rule, worth) else {
            return Some(OverLimit { rule_index: i as u8, rule_name: rule.name, left: 0, resets_at: NO_PRICE });
        };
        let end = period_end(org, i, c, now);
        let spent = if end == 0 { 0 } else { org.spending[i].spent[c] };
        let left = rule.limits[c].saturating_sub(spent);
        if amount > left {
            return Some(OverLimit { rule_index: i as u8, rule_name: rule.name, left, resets_at: end });
        }
    }
    None
}

/// Count a payment toward every spending limit that covers it: the limits
/// for everyone, and the requester's personal ones. Returns one
/// bit per rule it was counted under.
pub fn count_spending(org: &mut Org, proposer: u8, chain: u8, worth: &Worth, now: i64) -> Result<u8> {
    let c = chain as usize;
    let mut mask = 0u8;
    for i in 0..(org.rule_count as usize).min(MAX_RULES) {
        if !covers(&org.rules[i], proposer, chain) {
            continue;
        }
        let amount = worth_for(&org.rules[i], worth).ok_or(TreasuryError::NoRecentPrice)?;
        if period_end(org, i, c, now) == 0 {
            // A new period: from this payment, or the calendar period it falls in.
            org.spending[i].started_at[c] = period_start(org.rules[i].period_seconds, now);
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
            // A dollar limit gets back the dollars it counted at the request.
            let counted = if in_dollars(&org.rules[i]) { payment.limit_left } else { payment.amount };
            let window = &mut org.spending[i];
            if window.started_at[c] <= payment.created_at {
                window.spent[c] = window.spent[c].saturating_sub(counted);
            }
        }
    }
    payment.spend_mask = 0;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Seconds since 1970 for a UTC date and time of day.
    fn at(year: i64, month: i64, day: i64, hour: i64) -> i64 {
        (first_of_month(year, month) + day - 1) * DAY + hour * 3_600
    }

    #[test]
    fn calendar_dates_round_trip() {
        assert_eq!(first_of_month(1970, 1), 0);
        assert_eq!(at(2026, 12, 3, 0), 1_796_256_000);
        for (y, m) in [(1970, 1), (1999, 12), (2000, 2), (2024, 2), (2026, 12), (2100, 3)] {
            let first = first_of_month(y, m);
            assert_eq!(year_month(first), (y, m));
            assert_eq!(year_month(first - 1), if m == 1 { (y - 1, 12) } else { (y, m - 1) });
        }
    }

    #[test]
    fn calendar_periods_start_and_end_on_utc_boundaries() {
        // Thursday 3 December 2026, 15:00 UTC.
        let now = at(2026, 12, 3, 15);
        assert_eq!(period_start(PERIOD_CALENDAR_DAY, now), at(2026, 12, 3, 0));
        assert_eq!(period_end_from(PERIOD_CALENDAR_DAY, at(2026, 12, 3, 0)), at(2026, 12, 4, 0));
        // The week runs Monday 30 November to Monday 7 December.
        assert_eq!(period_start(PERIOD_CALENDAR_WEEK, now), at(2026, 11, 30, 0));
        assert_eq!(period_end_from(PERIOD_CALENDAR_WEEK, at(2026, 11, 30, 0)), at(2026, 12, 7, 0));
        // A Monday at midnight starts its own week; the second before belongs to the last one.
        assert_eq!(period_start(PERIOD_CALENDAR_WEEK, at(2026, 12, 7, 0)), at(2026, 12, 7, 0));
        assert_eq!(period_start(PERIOD_CALENDAR_WEEK, at(2026, 12, 7, 0) - 1), at(2026, 11, 30, 0));
        // December runs into January of the next year.
        assert_eq!(period_start(PERIOD_CALENDAR_MONTH, now), at(2026, 12, 1, 0));
        assert_eq!(period_end_from(PERIOD_CALENDAR_MONTH, at(2026, 12, 1, 0)), at(2027, 1, 1, 0));
        // February in a leap year and in a common year.
        assert_eq!(period_end_from(PERIOD_CALENDAR_MONTH, at(2024, 2, 1, 0)) - at(2024, 2, 1, 0), 29 * DAY);
        assert_eq!(period_end_from(PERIOD_CALENDAR_MONTH, at(2026, 2, 1, 0)) - at(2026, 2, 1, 0), 28 * DAY);
    }

    #[test]
    fn a_fixed_period_runs_from_its_first_payment() {
        assert_eq!(period_start(3_600, 12_345), 12_345);
        assert_eq!(period_end_from(3_600, 12_345), 15_945);
    }
}
