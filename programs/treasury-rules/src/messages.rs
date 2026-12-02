//! Builds the exact bytes each chain signs, from the payment's fields.
//!
//! The program builds these bytes itself, so the payment that the rules
//! checked is the payment that gets signed. A client never hands the program
//! raw bytes to sign.
//!
//! - Solana: a legacy transaction message with one System Program transfer.
//! - Ethereum: an EIP-1559 transaction with no data, `0x02 || rlp([...])`.
//! - Bitcoin: one BIP-143 signing preimage per input, for P2WPKH inputs.

use alloc::vec::Vec;

/// Solana's System Program address: 32 zero bytes.
const SYSTEM_PROGRAM: [u8; 32] = [0u8; 32];

/// The serialized message of a Solana transaction that moves `lamports` from
/// `from` to `to`, with `from` paying the fee.
pub fn solana_transfer_message(
    from: &[u8; 32],
    to: &[u8; 32],
    lamports: u64,
    recent_blockhash: &[u8; 32],
) -> Vec<u8> {
    let mut m = Vec::with_capacity(150);
    // Header: 1 signature required, 0 read-only signed, 1 read-only unsigned
    // (the System Program).
    m.extend_from_slice(&[1, 0, 1]);
    // Account keys (compact-u16 length 3).
    m.push(3);
    m.extend_from_slice(from);
    m.extend_from_slice(to);
    m.extend_from_slice(&SYSTEM_PROGRAM);
    m.extend_from_slice(recent_blockhash);
    // One instruction: program index 2, accounts [0, 1], 12 bytes of data.
    m.push(1);
    m.push(2);
    m.push(2);
    m.extend_from_slice(&[0, 1]);
    m.push(12);
    // System Program instruction 2 = Transfer, then the amount.
    m.extend_from_slice(&2u32.to_le_bytes());
    m.extend_from_slice(&lamports.to_le_bytes());
    m
}

/// The fields of an EIP-1559 transfer with no call data.
pub struct EthTransfer {
    pub chain_id: u64,
    pub nonce: u64,
    pub max_priority_fee_per_gas: u64,
    pub max_fee_per_gas: u64,
    pub gas_limit: u64,
    pub to: [u8; 20],
    pub value: u128,
}

/// `0x02 || rlp([chain_id, nonce, max_priority_fee, max_fee, gas_limit, to,
/// value, data = "", access_list = []])`: the bytes whose Keccak-256 an
/// Ethereum account signs.
pub fn eth_transfer_message(tx: &EthTransfer) -> Vec<u8> {
    let mut payload = Vec::with_capacity(64);
    rlp_uint(&mut payload, tx.chain_id as u128);
    rlp_uint(&mut payload, tx.nonce as u128);
    rlp_uint(&mut payload, tx.max_priority_fee_per_gas as u128);
    rlp_uint(&mut payload, tx.max_fee_per_gas as u128);
    rlp_uint(&mut payload, tx.gas_limit as u128);
    rlp_bytes(&mut payload, &tx.to);
    rlp_uint(&mut payload, tx.value);
    rlp_bytes(&mut payload, &[]);
    // Empty access list.
    payload.push(0xc0);

    let mut m = Vec::with_capacity(payload.len().saturating_add(4));
    m.push(0x02);
    rlp_list_header(&mut m, payload.len());
    m.extend_from_slice(&payload);
    m
}

fn rlp_uint(out: &mut Vec<u8>, value: u128) {
    if value == 0 {
        out.push(0x80);
        return;
    }
    let bytes = value.to_be_bytes();
    let first = bytes.iter().position(|b| *b != 0).unwrap_or(15);
    rlp_bytes(out, &bytes[first..]);
}

fn rlp_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    if bytes.len() == 1 && bytes[0] < 0x80 {
        out.push(bytes[0]);
    } else {
        // Every string here is shorter than 56 bytes.
        out.push(0x80u8.saturating_add(bytes.len() as u8));
        out.extend_from_slice(bytes);
    }
}

fn rlp_list_header(out: &mut Vec<u8>, len: usize) {
    if len < 56 {
        out.push(0xc0u8.saturating_add(len as u8));
    } else {
        let bytes = (len as u64).to_be_bytes();
        let first = bytes.iter().position(|b| *b != 0).unwrap_or(7);
        let len_bytes = &bytes[first..];
        out.push(0xf7u8.saturating_add(len_bytes.len() as u8));
        out.extend_from_slice(len_bytes);
    }
}

/// One unspent output the payment spends.
#[derive(Clone, Copy)]
pub struct BtcInput {
    /// The funding transaction's id in internal byte order (as serialized
    /// in a transaction, the reverse of how explorers display it).
    pub txid: [u8; 32],
    pub vout: u32,
    pub value: u64,
}

/// One output of the payment.
pub struct BtcOutput<'a> {
    pub value: u64,
    pub script: &'a [u8],
}

/// Every input uses this sequence: final for locktime, opts in to
/// replace-by-fee.
pub const BTC_SEQUENCE: u32 = 0xffff_fffd;
pub const BTC_VERSION: u32 = 2;
pub const BTC_LOCKTIME: u32 = 0;
/// SIGHASH_ALL.
pub const BTC_SIGHASH_ALL: u32 = 1;

/// The BIP-143 preimage for input `index`, spending a P2WPKH output whose
/// key hash is `pubkey_hash`. The network signs its double SHA-256.
pub fn btc_p2wpkh_preimage(
    inputs: &[BtcInput],
    outputs: &[BtcOutput],
    index: usize,
    pubkey_hash: &[u8; 20],
    sha256: &dyn Fn(&[&[u8]]) -> [u8; 32],
) -> Vec<u8> {
    let dsha = |parts: &[&[u8]]| -> [u8; 32] {
        let once = sha256(parts);
        sha256(&[&once])
    };

    let mut prevouts = Vec::with_capacity(inputs.len().saturating_mul(36));
    let mut sequences = Vec::with_capacity(inputs.len().saturating_mul(4));
    for input in inputs {
        prevouts.extend_from_slice(&input.txid);
        prevouts.extend_from_slice(&input.vout.to_le_bytes());
        sequences.extend_from_slice(&BTC_SEQUENCE.to_le_bytes());
    }
    let mut outs = Vec::with_capacity(outputs.len().saturating_mul(43));
    for output in outputs {
        outs.extend_from_slice(&output.value.to_le_bytes());
        outs.push(output.script.len() as u8);
        outs.extend_from_slice(output.script);
    }

    let input = inputs[index];
    let mut p = Vec::with_capacity(182);
    p.extend_from_slice(&BTC_VERSION.to_le_bytes());
    p.extend_from_slice(&dsha(&[&prevouts]));
    p.extend_from_slice(&dsha(&[&sequences]));
    p.extend_from_slice(&input.txid);
    p.extend_from_slice(&input.vout.to_le_bytes());
    // scriptCode for P2WPKH: OP_DUP OP_HASH160 <20> OP_EQUALVERIFY OP_CHECKSIG.
    p.extend_from_slice(&[0x19, 0x76, 0xa9, 0x14]);
    p.extend_from_slice(pubkey_hash);
    p.extend_from_slice(&[0x88, 0xac]);
    p.extend_from_slice(&input.value.to_le_bytes());
    p.extend_from_slice(&BTC_SEQUENCE.to_le_bytes());
    p.extend_from_slice(&dsha(&[&outs]));
    p.extend_from_slice(&BTC_LOCKTIME.to_le_bytes());
    p.extend_from_slice(&BTC_SIGHASH_ALL.to_le_bytes());
    p
}

/// The P2WPKH output script for a key hash: `OP_0 <20 bytes>`.
pub fn p2wpkh_script(pubkey_hash: &[u8; 20]) -> [u8; 22] {
    let mut s = [0u8; 22];
    s[0] = 0x00;
    s[1] = 0x14;
    s[2..].copy_from_slice(pubkey_hash);
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rlp_small_values() {
        let mut v = Vec::new();
        rlp_uint(&mut v, 0);
        rlp_uint(&mut v, 1);
        rlp_uint(&mut v, 0x7f);
        rlp_uint(&mut v, 0x80);
        rlp_uint(&mut v, 21000);
        assert_eq!(v, [0x80, 0x01, 0x7f, 0x81, 0x80, 0x82, 0x52, 0x08]);
    }

    #[test]
    fn solana_message_shape() {
        let m = solana_transfer_message(&[1; 32], &[2; 32], 5, &[3; 32]);
        // 3 header + 1 + 96 keys + 32 blockhash + 1 + 1 + 1 + 2 + 1 + 12 data.
        assert_eq!(m.len(), 150);
        assert_eq!(&m[m.len() - 8..], &5u64.to_le_bytes());
    }

    fn hex(bytes: &[u8]) -> alloc::string::String {
        use core::fmt::Write;
        let mut s = alloc::string::String::new();
        for b in bytes {
            write!(s, "{b:02x}").unwrap();
        }
        s
    }

    // The same vectors as packages/core/test/chains.test.ts: the program and
    // the console build the same bytes.

    #[test]
    fn eth_vector_matches_the_console() {
        let m = eth_transfer_message(&EthTransfer {
            chain_id: 11155111,
            nonce: 3,
            max_priority_fee_per_gas: 1_000_000_000,
            max_fee_per_gas: 30_000_000_000,
            gas_limit: 21_000,
            to: [0xab; 20],
            value: 500_000_000_000_000_000,
        });
        assert_eq!(
            hex(&m),
            "02f383aa36a703843b9aca008506fc23ac0082520894abababababababababababababababababababab8806f05b59d3b2000080c0"
        );
    }

    #[test]
    fn solana_vector_matches_the_console() {
        let m = solana_transfer_message(&[1; 32], &[2; 32], 5, &[3; 32]);
        assert_eq!(
            hex(&m),
            "01000103010101010101010101010101010101010101010101010101010101010101010102020202020202020202020202020202020202020202020202020202020202020000000000000000000000000000000000000000000000000000000000000000030303030303030303030303030303030303030303030303030303030303030301020200010c020000000500000000000000"
        );
    }

    #[test]
    fn btc_vector_matches_the_console() {
        let pkh: [u8; 20] = [
            0x9d, 0x69, 0x54, 0x74, 0xa3, 0x03, 0xac, 0x6d, 0x74, 0xd1, 0x79, 0x6d, 0x37, 0x52,
            0xf0, 0x78, 0x95, 0x91, 0x8b, 0xd2,
        ];
        let inputs = [
            BtcInput { txid: [1; 32], vout: 0, value: 200_000 },
            BtcInput { txid: [2; 32], vout: 1, value: 150_000 },
        ];
        let mut recipient = [0x5au8; 22];
        recipient[0] = 0x00;
        recipient[1] = 0x14;
        let own = p2wpkh_script(&pkh);
        let outputs = [
            BtcOutput { value: 300_000, script: &recipient },
            BtcOutput { value: 48_000, script: &own },
        ];
        let sha = |parts: &[&[u8]]| solana_sha256_hasher::hashv(parts).to_bytes();
        assert_eq!(
            hex(&btc_p2wpkh_preimage(&inputs, &outputs, 0, &pkh, &sha)),
            "02000000c16098f3121cb603005f02f21b17a2d83c2df7362824e393e8e8686a86192227957879fdce4d8ab885e32ff307d54e75884da52522cc53d3c4fdb60edb69a0980101010101010101010101010101010101010101010101010101010101010101000000001976a9149d695474a303ac6d74d1796d3752f07895918bd288ac400d030000000000fdffffff002d764183e89213b68b84c69e4ff6bd257d7b63945f2d4602f81e6f7182bdfe0000000001000000"
        );
        assert_eq!(
            hex(&btc_p2wpkh_preimage(&inputs, &outputs, 1, &pkh, &sha)),
            "02000000c16098f3121cb603005f02f21b17a2d83c2df7362824e393e8e8686a86192227957879fdce4d8ab885e32ff307d54e75884da52522cc53d3c4fdb60edb69a0980202020202020202020202020202020202020202020202020202020202020202010000001976a9149d695474a303ac6d74d1796d3752f07895918bd288acf049020000000000fdffffff002d764183e89213b68b84c69e4ff6bd257d7b63945f2d4602f81e6f7182bdfe0000000001000000"
        );
    }
}
