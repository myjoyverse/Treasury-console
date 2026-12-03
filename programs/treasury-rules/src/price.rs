//! Reading a coin's dollar price from a Pyth price account.
//!
//! Pyth publishes prices signed by its network. Pyth's receiver program on
//! Solana checks those signatures and stores the price in an account it
//! owns. This module reads such an account: it trusts the price because the
//! receiver program owns the account and marks it fully verified, not
//! because of who put it there.

use anchor_lang::prelude::*;

use crate::{TreasuryError, CHAIN_BITCOIN, CHAIN_ETHEREUM, CHAIN_SOLANA};

/// Pyth's receiver program, at the same address on devnet and mainnet.
pub const PYTH_RECEIVER: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

/// A price older than this is not used: ten minutes.
pub const MAX_PRICE_AGE_SECONDS: i64 = 600;

/// The first eight bytes of a Pyth price account ("PriceUpdateV2").
const PRICE_ACCOUNT_TAG: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];
/// The account's verification level when every required signature was checked.
const FULLY_VERIFIED: u8 = 1;

/// Pyth's ids for the three dollar prices.
const SOL_USD: [u8; 32] = hex("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d");
const ETH_USD: [u8; 32] = hex("ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace");
const BTC_USD: [u8; 32] = hex("e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43");

const fn hex(text: &str) -> [u8; 32] {
    const fn digit(c: u8) -> u8 {
        match c {
            b'0'..=b'9' => c - b'0',
            _ => c - b'a' + 10,
        }
    }
    let bytes = text.as_bytes();
    let mut out = [0u8; 32];
    let mut i = 0;
    while i < 32 {
        out[i] = digit(bytes[2 * i]) * 16 + digit(bytes[2 * i + 1]);
        i += 1;
    }
    out
}

/// The price id and the number of decimals of a chain's coin.
fn coin(chain: u8) -> Result<([u8; 32], u32)> {
    match chain {
        CHAIN_SOLANA => Ok((SOL_USD, 9)),
        CHAIN_ETHEREUM => Ok((ETH_USD, 18)),
        CHAIN_BITCOIN => Ok((BTC_USD, 8)),
        _ => err!(TreasuryError::WrongChain),
    }
}

/// A dollar price: one whole coin costs `price * 10^exponent` dollars.
#[derive(Clone, Copy)]
pub struct Price {
    pub price: u128,
    pub exponent: i32,
}

/// Read the price of a chain's coin from a Pyth price account.
///
/// Fails when the account is not a fully verified Pyth price for that coin.
/// Returns None when it is one but is too old to use, or not positive.
pub fn read(data: &[u8], owner: &Pubkey, chain: u8, now: i64) -> Result<Option<Price>> {
    require_keys_eq!(*owner, PYTH_RECEIVER, TreasuryError::NotAPythPrice);
    // tag 8, writer 32, level 1, price id 32, price 8, confidence 8, exponent 4, time 8.
    require!(data.len() >= 101 && data[..8] == PRICE_ACCOUNT_TAG, TreasuryError::NotAPythPrice);
    require!(data[40] == FULLY_VERIFIED, TreasuryError::NotAPythPrice);
    let (id, _) = coin(chain)?;
    require!(data[41..73] == id, TreasuryError::NotAPythPrice);
    let price = i64::from_le_bytes(data[73..81].try_into().unwrap());
    let confidence = u64::from_le_bytes(data[81..89].try_into().unwrap());
    let exponent = i32::from_le_bytes(data[89..93].try_into().unwrap());
    let published = i64::from_le_bytes(data[93..101].try_into().unwrap());
    if price <= 0 || now.saturating_sub(published) > MAX_PRICE_AGE_SECONDS {
        return Ok(None);
    }
    // Pyth gives a price and how far off it may be. Limits use the high
    // side, so that a payment is never valued below what it may be worth.
    Ok(Some(Price { price: price as u128 + confidence as u128, exponent }))
}

/// What an amount of a chain's coin is worth, in millionths of a dollar,
/// rounded up.
pub fn dollars(chain: u8, amount: u128, price: &Price) -> Result<u128> {
    let (_, decimals) = coin(chain)?;
    let product = amount.checked_mul(price.price).ok_or(TreasuryError::Overflow)?;
    // amount / 10^decimals coins, times price * 10^exponent dollars, times 10^6.
    let shift = 6 + price.exponent as i64 - decimals as i64;
    if shift >= 0 {
        let factor = 10u128.checked_pow(shift as u32).ok_or(TreasuryError::Overflow)?;
        Ok(product.checked_mul(factor).ok_or(TreasuryError::Overflow)?)
    } else {
        let divisor = 10u128.checked_pow((-shift) as u32).ok_or(TreasuryError::Overflow)?;
        Ok(product.div_ceil(divisor))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(id: [u8; 32], price: i64, confidence: u64, exponent: i32, published: i64) -> Vec<u8> {
        let mut data = Vec::new();
        data.extend_from_slice(&PRICE_ACCOUNT_TAG);
        data.extend_from_slice(&[7u8; 32]);
        data.push(FULLY_VERIFIED);
        data.extend_from_slice(&id);
        data.extend_from_slice(&price.to_le_bytes());
        data.extend_from_slice(&confidence.to_le_bytes());
        data.extend_from_slice(&exponent.to_le_bytes());
        data.extend_from_slice(&published.to_le_bytes());
        data.resize(134, 0);
        data
    }

    #[test]
    fn reads_a_real_devnet_price_account() {
        // The SOL price account on devnet, 3 December 2026: $64.95016027, give or take $0.02897094.
        let data = hex_bytes("22f123639d7ef4cd60314704340deddf371fd42472148f248e9d1a6d1a5eb2ac3acd8b7fd5d6b24301ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d5b14228301000000c6342c0000000000f8ffffffcb46116b00000000ca46116b000000000864aa88010000004d9f34000000000092d9871f0000000000");
        let published = 1_796_294_347;
        let price = read(&data, &PYTH_RECEIVER, CHAIN_SOLANA, published + 30).unwrap().unwrap();
        assert_eq!((price.price, price.exponent), (6_495_016_027 + 2_897_094, -8));
        // Ten minutes old is still used; a second more is not.
        assert!(read(&data, &PYTH_RECEIVER, CHAIN_SOLANA, published + 600).unwrap().is_some());
        assert!(read(&data, &PYTH_RECEIVER, CHAIN_SOLANA, published + 601).unwrap().is_none());
        // It is not a price for another coin, nor one from another program.
        assert!(read(&data, &PYTH_RECEIVER, CHAIN_ETHEREUM, published).is_err());
        assert!(read(&data, &Pubkey::default(), CHAIN_SOLANA, published).is_err());
    }

    #[test]
    fn refuses_accounts_that_are_not_fully_verified_prices() {
        let good = account(ETH_USD, 2_000_00000000, 0, -8, 100);
        assert!(read(&good, &PYTH_RECEIVER, CHAIN_ETHEREUM, 100).unwrap().is_some());
        let mut partial = good.clone();
        partial[40] = 0;
        assert!(read(&partial, &PYTH_RECEIVER, CHAIN_ETHEREUM, 100).is_err());
        let mut other = good.clone();
        other[0] ^= 1;
        assert!(read(&other, &PYTH_RECEIVER, CHAIN_ETHEREUM, 100).is_err());
        assert!(read(&good[..80], &PYTH_RECEIVER, CHAIN_ETHEREUM, 100).is_err());
        // A price of zero or less is not used.
        let zero = account(ETH_USD, 0, 0, -8, 100);
        assert!(read(&zero, &PYTH_RECEIVER, CHAIN_ETHEREUM, 100).unwrap().is_none());
    }

    #[test]
    fn values_each_coin_in_millionths_of_a_dollar() {
        let p = |price: u128, exponent: i32| Price { price, exponent };
        // 0.5 SOL at $64.95016027 is $32.475081 (rounded up from 32.475080135).
        assert_eq!(dollars(CHAIN_SOLANA, 500_000_000, &p(6_495_016_027, -8)).unwrap(), 32_475_081);
        // 0.01 ETH at $2,000 is $20.
        assert_eq!(dollars(CHAIN_ETHEREUM, 10_000_000_000_000_000, &p(200_000_000_000, -8)).unwrap(), 20_000_000);
        // 100,000 satoshis at $53,254.50 is $53.2545.
        assert_eq!(dollars(CHAIN_BITCOIN, 100_000, &p(5_325_450, -2)).unwrap(), 53_254_500);
        // One lamport is worth less than a millionth of a dollar: it rounds up to one.
        assert_eq!(dollars(CHAIN_SOLANA, 1, &p(6_495_016_027, -8)).unwrap(), 1);
        // A price with a positive exponent.
        assert_eq!(dollars(CHAIN_BITCOIN, 100_000_000, &p(5, 4)).unwrap(), 50_000_000_000);
    }

    fn hex_bytes(text: &str) -> Vec<u8> {
        (0..text.len() / 2).map(|i| u8::from_str_radix(&text[2 * i..2 * i + 2], 16).unwrap()).collect()
    }
}
