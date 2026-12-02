//! Checks a passkey (WebAuthn) approval.
//!
//! Solana checks P-256 signatures with its secp256r1 precompile, which runs
//! before any program and fails the whole transaction on a bad signature.
//! The precompile proves only that some key signed some bytes. This module
//! checks that the key is the member's passkey and that the signed bytes
//! carry this action's challenge. It follows the pattern of the ikavery
//! example in the ika documentation.

use anchor_lang::prelude::*;
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

use crate::TreasuryError;

/// The secp256r1 precompile's program id.
pub const SECP256R1_PROGRAM_ID: Pubkey =
    pubkey!("Secp256r1SigVerify1111111111111111111111111");

/// `{"type":"webauthn.get","challenge":"`: how a browser's client data for
/// an assertion starts.
const CLIENT_DATA_PREFIX: &[u8] = br#"{"type":"webauthn.get","challenge":""#;
/// A 32-byte challenge in unpadded base64url is 43 characters.
const CHALLENGE_BASE64_LEN: usize = 43;
/// Authenticator data is at least the RP id hash (32), flags (1) and the
/// signature counter (4).
const AUTHENTICATOR_DATA_MIN_LEN: usize = 37;
const FLAG_USER_PRESENT: u8 = 0x01;

/// Check that the instruction before this one is a secp256r1 precompile
/// check of `passkey`'s signature over a WebAuthn assertion for `challenge`.
pub fn verify_passkey(
    instructions_sysvar: &AccountInfo,
    passkey: &[u8; 33],
    challenge: &[u8; 32],
    client_data_json: &[u8],
) -> Result<()> {
    let current = load_current_index_checked(instructions_sysvar)?;
    let previous = current
        .checked_sub(1)
        .ok_or(TreasuryError::MissingPasskeySignature)?;
    let precompile = load_instruction_at_checked(previous as usize, instructions_sysvar)?;
    require_keys_eq!(
        precompile.program_id,
        SECP256R1_PROGRAM_ID,
        TreasuryError::MissingPasskeySignature
    );
    let data = &precompile.data;
    // Exactly one signature, and every offset points into the precompile's
    // own data (instruction index u16::MAX).
    require!(data.first() == Some(&1), TreasuryError::MissingPasskeySignature);
    let read_u16 = |at: usize| -> Result<u16> {
        data.get(at..at.saturating_add(2))
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .ok_or(error!(TreasuryError::MissingPasskeySignature))
    };
    let offset = |index: usize| read_u16(2usize.saturating_add(index.saturating_mul(2)));
    let signature_instruction = offset(1)?;
    let public_key_offset = offset(2)?;
    let public_key_instruction = offset(3)?;
    let message_offset = offset(4)?;
    let message_size = offset(5)?;
    let message_instruction = offset(6)?;
    require!(
        signature_instruction == u16::MAX
            && public_key_instruction == u16::MAX
            && message_instruction == u16::MAX,
        TreasuryError::MissingPasskeySignature
    );

    let key_start = public_key_offset as usize;
    let signed_key = data
        .get(key_start..key_start.saturating_add(33))
        .ok_or(error!(TreasuryError::MissingPasskeySignature))?;
    require!(signed_key == passkey, TreasuryError::PasskeyMismatch);

    // WebAuthn signs `authenticator_data || sha256(client_data_json)`.
    let message_start = message_offset as usize;
    let message = data
        .get(message_start..message_start.saturating_add(message_size as usize))
        .ok_or(error!(TreasuryError::MissingPasskeySignature))?;
    let authenticator_len = message
        .len()
        .checked_sub(32)
        .filter(|len| *len >= AUTHENTICATOR_DATA_MIN_LEN)
        .ok_or(error!(TreasuryError::ChallengeMismatch))?;
    let (authenticator_data, client_data_hash) = message.split_at(authenticator_len);
    require!(
        authenticator_data[32] & FLAG_USER_PRESENT != 0,
        TreasuryError::ChallengeMismatch
    );
    require!(
        solana_sha256_hasher::hash(client_data_json).to_bytes() == client_data_hash,
        TreasuryError::ChallengeMismatch
    );

    let encoded = base64url_32(challenge);
    let starts_right = client_data_json
        .strip_prefix(CLIENT_DATA_PREFIX)
        .and_then(|rest| rest.split_at_checked(CHALLENGE_BASE64_LEN))
        .is_some_and(|(found, rest)| found == encoded && rest.first() == Some(&b'"'));
    require!(starts_right, TreasuryError::ChallengeMismatch);
    Ok(())
}

/// Unpadded base64url of 32 bytes: 43 characters.
pub fn base64url_32(bytes: &[u8; 32]) -> [u8; CHALLENGE_BASE64_LEN] {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = [0u8; CHALLENGE_BASE64_LEN];
    let mut o = 0usize;
    let mut i = 0usize;
    while i < 32 {
        let b0 = bytes[i] as u32;
        let b1 = bytes.get(i + 1).copied().unwrap_or(0) as u32;
        let b2 = bytes.get(i + 2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        let chars = [
            ALPHABET[((n >> 18) & 63) as usize],
            ALPHABET[((n >> 12) & 63) as usize],
            ALPHABET[((n >> 6) & 63) as usize],
            ALPHABET[(n & 63) as usize],
        ];
        // The last group has 2 bytes, so 3 characters.
        let take = if i + 3 <= 32 { 4 } else { 3 };
        out[o..o + take].copy_from_slice(&chars[..take]);
        o += take;
        i += 3;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_matches_known_value() {
        let bytes = [0xffu8; 32];
        let s = base64url_32(&bytes);
        assert_eq!(&s[..], b"__________________________________________8");
        let zero = base64url_32(&[0u8; 32]);
        assert_eq!(&zero[..], b"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    }
}
