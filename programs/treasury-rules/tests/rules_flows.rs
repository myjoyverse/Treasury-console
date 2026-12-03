//! Rule flow tests: the rules program runs under LiteSVM against the real ika
//! program (the test build in the ika pre-alpha repository).
//!
//! Build the program first: `npm run build:program` (or
//! `cargo build-sbf --tools-version v1.54 --arch v3 --manifest-path programs/treasury-rules/Cargo.toml`).

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use ika_dwallet_litesvm_test::*;
use sha2::{Digest, Sha256};
use solana_keypair::Keypair;
use solana_signer::Signer;
use treasury_rules as tr;

const PROGRAM_SO: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../target/test-build/treasury_rules.so"
);

const LAMPORTS_PER_SOL: u128 = 1_000_000_000;
const WEI_PER_ETH: u128 = 1_000_000_000_000_000_000;

// ── Conversions between the anchor and LiteSVM types ──

fn pk(p: &anchor_lang::prelude::Pubkey) -> Pubkey {
    Pubkey::new_from_array(p.to_bytes())
}
fn apk(p: &Pubkey) -> anchor_lang::prelude::Pubkey {
    anchor_lang::prelude::Pubkey::new_from_array(p.to_bytes())
}
fn kp(k: &Keypair) -> anchor_lang::prelude::Pubkey {
    apk(&keypair_pubkey(k))
}

fn ix(accounts: impl ToAccountMetas, data: impl InstructionData, extra: Vec<AccountMeta>) -> Instruction {
    let mut metas: Vec<AccountMeta> = accounts
        .to_account_metas(None)
        .into_iter()
        .map(|m| AccountMeta {
            pubkey: pk(&m.pubkey),
            is_signer: m.is_signer,
            is_writable: m.is_writable,
        })
        .collect();
    metas.extend(extra);
    Instruction {
        program_id: pk(&tr::ID),
        accounts: metas,
        data: data.data(),
    }
}

fn name(text: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    out[..text.len()].copy_from_slice(text.as_bytes());
    out
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &pk(&tr::ID)).0
}

fn read<T: AccountDeserialize>(ctx: &DWalletTestContext, address: &Pubkey) -> T {
    let data = ctx.get_account_data(address).expect("account exists");
    T::try_deserialize(&mut &data[..]).expect("deserialize")
}

fn expect_error(result: Result<(), String>, code: u32) {
    match result {
        Ok(()) => panic!("expected custom error {code}, but the transaction succeeded"),
        Err(e) => assert!(e.contains(&format!("Custom({code})")), "expected Custom({code}), got {e}"),
    }
}

fn err_code(e: tr::TreasuryError) -> u32 {
    6000 + e as u32
}

// ── The test organization ──

struct Org {
    org: Pubkey,
    admin: Keypair,
    bob: Keypair,
    carol: Keypair,
    auditor: Keypair,
    sol_wallet: Pubkey,
    sol_dwallet: Pubkey,
    sol_key: [u8; 32],
    k1_wallet: Pubkey,
    k1_dwallet: Pubkey,
    request_key: [u8; 32],
    bob_passkey: p256::ecdsa::SigningKey,
}

const SOL_RECIPIENT: [u8; 32] = [21u8; 32];
const ETH_RECIPIENT: [u8; 20] = [0xabu8; 20];

fn btc_recipient_script() -> Vec<u8> {
    let mut s = vec![0x00, 0x14];
    s.extend_from_slice(&[0x5au8; 20]);
    s
}

fn send(ctx: &mut DWalletTestContext, signers: &[&Keypair], ixs: &[Instruction]) -> Result<(), String> {
    // A new blockhash for every transaction, so a retry of the same
    // instructions is a new transaction.
    ctx.svm.expire_blockhash();
    let payer = ctx.clone_payer();
    let mut all: Vec<&Keypair> = vec![&payer];
    all.extend_from_slice(signers);
    ctx.try_send_tx(&all, ixs).map(|_| ()).map_err(|f| format!("{f:?}"))
}

fn setup() -> (DWalletTestContext, Org) {
    let mut ctx = DWalletTestContext::new();
    ctx.deploy_program_at(&pk(&tr::ID), PROGRAM_SO);
    let payer = ctx.clone_payer();

    let admin = ctx.new_funded_keypair();
    let bob = ctx.new_funded_keypair();
    let carol = ctx.new_funded_keypair();
    let auditor = ctx.new_funded_keypair();
    let org_key = Keypair::new();
    let org = pda(&[b"org", keypair_pubkey(&org_key).as_ref()]);
    let request_key = [9u8; 32];

    let members = vec![
        tr::MemberInit { key: kp(&admin), role: tr::ROLE_ADMIN, name: name("Ops lead") },
        tr::MemberInit { key: kp(&bob), role: tr::ROLE_APPROVER, name: name("Founder") },
        tr::MemberInit { key: kp(&carol), role: tr::ROLE_APPROVER, name: name("Finance lead") },
    ];
    send(
        &mut ctx,
        &[&admin],
        &[ix(
            tr::accounts::CreateOrg {
                org: apk(&org),
                creator: kp(&admin),
                payer: kp(&payer),
                system_program: anchor_lang::system_program::ID,
            },
            tr::instruction::CreateOrg {
                org_key: kp(&org_key),
                name: name("Acme Labs"),
                signer_request_key: request_key,
                members,
            },
            vec![],
        )],
    )
    .unwrap();

    // An auditor, added after creation.
    send(
        &mut ctx,
        &[&admin],
        &[ix(
            tr::accounts::AdminAction { org: apk(&org), admin: kp(&admin) },
            tr::instruction::AddMember {
                member: tr::MemberInit { key: kp(&auditor), role: tr::ROLE_AUDITOR, name: name("Auditor") },
            },
            vec![],
        )],
    )
    .unwrap();

    // Bob's passkey.
    let bob_passkey = p256::ecdsa::SigningKey::from_slice(&[3u8; 32]).unwrap();
    let compressed = bob_passkey.verifying_key().to_encoded_point(true);
    let mut passkey = [0u8; 33];
    passkey.copy_from_slice(compressed.as_bytes());
    send(
        &mut ctx,
        &[&admin],
        &[ix(
            tr::accounts::AdminAction { org: apk(&org), admin: kp(&admin) },
            tr::instruction::SetMemberPasskey { member_index: 1, passkey },
            vec![],
        )],
    )
    .unwrap();

    // Two dWallets, owned by the admin, registered, then handed to the program.
    let (cpi_authority, _) = ctx.cpi_authority_for(&pk(&tr::ID));
    let sol_key = [33u8; 32];
    let sol_dwallet = ctx.create_dwallet(&keypair_pubkey(&admin), CURVE_CURVE25519, 32, &sol_key);
    let k1_key = k256::SecretKey::from_slice(&[5u8; 32]).unwrap().public_key();
    let k1_bytes = k256::elliptic_curve::sec1::ToEncodedPoint::to_encoded_point(&k1_key, true);
    let mut k1_padded = [0u8; 65];
    k1_padded[..33].copy_from_slice(k1_bytes.as_bytes());
    let k1_dwallet = ctx.create_dwallet(&keypair_pubkey(&admin), CURVE_SECP256K1, 33, &k1_padded);

    let mut wallets = vec![];
    for dwallet in [sol_dwallet, k1_dwallet] {
        let wallet = pda(&[b"wallet", dwallet.as_ref()]);
        send(
            &mut ctx,
            &[&admin],
            &[ix(
                tr::accounts::RegisterWallet {
                    org: apk(&org),
                    wallet: apk(&wallet),
                    dwallet: apk(&dwallet),
                    dwallet_owner: kp(&admin),
                    admin: kp(&admin),
                    payer: kp(&payer),
                    system_program: anchor_lang::system_program::ID,
                },
                tr::instruction::RegisterWallet {},
                vec![],
            )],
        )
        .unwrap();
        ctx.transfer_dwallet(&dwallet, &admin, &cpi_authority);
        wallets.push(wallet);
    }

    let o = Org {
        org,
        admin,
        bob,
        carol,
        auditor,
        sol_wallet: wallets[0],
        sol_dwallet,
        sol_key,
        k1_wallet: wallets[1],
        k1_dwallet,
        request_key,
        bob_passkey,
    };

    // The three templates, in order: approved recipients only; a per-payment
    // limit; and payments over a threshold need 2 of 3 approvers.
    let rules = vec![
        tr::Rule {
            kind: tr::rules::KIND_RECIPIENT_NOT_APPROVED,
            chains: 0b111,
            outcome: tr::rules::OUTCOME_BLOCK,
            approvals: 0,
            delay_seconds: 0,
            period_seconds: 0,
            limits: [0; 3],
            name: name("Approved recipients only"),
        },
        tr::Rule {
            kind: tr::rules::KIND_AMOUNT_ABOVE,
            chains: 0b111,
            outcome: tr::rules::OUTCOME_BLOCK,
            approvals: 0,
            delay_seconds: 0,
            period_seconds: 0,
            limits: [10 * LAMPORTS_PER_SOL, WEI_PER_ETH, 10_000_000],
            name: name("Per-payment limit"),
        },
        tr::Rule {
            kind: tr::rules::KIND_AMOUNT_ABOVE,
            chains: 0b111,
            outcome: tr::rules::OUTCOME_NEEDS_APPROVAL,
            approvals: 2,
            delay_seconds: 0,
            period_seconds: 0,
            limits: [LAMPORTS_PER_SOL, WEI_PER_ETH / 10, 1_000_000],
            name: name("Large payments need 2 of 3"),
        },
    ];
    admin_action(&mut ctx, &o, &o.admin, tr::instruction::SetRules { new_rules: rules }).unwrap();

    let mut eth = [0u8; 34];
    eth[..20].copy_from_slice(&ETH_RECIPIENT);
    let mut sol = [0u8; 34];
    sol[..32].copy_from_slice(&SOL_RECIPIENT);
    let mut btc = [0u8; 34];
    btc[..22].copy_from_slice(&btc_recipient_script());
    let recipients = vec![
        tr::Recipient { chain: tr::CHAIN_SOLANA, len: 32, address: sol, name: name("Payroll") },
        tr::Recipient { chain: tr::CHAIN_ETHEREUM, len: 20, address: eth, name: name("Exchange") },
        tr::Recipient { chain: tr::CHAIN_BITCOIN, len: 22, address: btc, name: name("Cold storage") },
    ];
    admin_action(&mut ctx, &o, &o.admin, tr::instruction::SetRecipients { recipients }).unwrap();

    (ctx, o)
}

fn admin_action(
    ctx: &mut DWalletTestContext,
    o: &Org,
    signer: &Keypair,
    data: impl InstructionData,
) -> Result<(), String> {
    send(
        ctx,
        &[signer],
        &[ix(tr::accounts::AdminAction { org: apk(&o.org), admin: kp(signer) }, data, vec![])],
    )
}

fn propose_args(chain: u8, recipient: &[u8], amount: u128) -> tr::ProposeArgs {
    tr::ProposeArgs {
        chain,
        recipient: recipient.to_vec(),
        amount,
        memo: name("test"),
        eth_chain_id: 11155111,
        eth_max_priority_fee_per_gas: 1_000_000_000,
        eth_max_fee_per_gas: 30_000_000_000,
        eth_gas_limit: 21_000,
        btc_fee: 2_000,
    }
}

/// Propose a payment and return its address.
fn propose(
    ctx: &mut DWalletTestContext,
    o: &Org,
    proposer: &Keypair,
    wallet: &Pubkey,
    args: tr::ProposeArgs,
) -> Result<Pubkey, String> {
    let org: tr::Org = read(ctx, &o.org);
    let payment = pda(&[b"payment", o.org.as_ref(), &org.payment_count.to_le_bytes()]);
    let payer = ctx.clone_payer();
    send(
        ctx,
        &[proposer],
        &[ix(
            tr::accounts::ProposePayment {
                org: apk(&o.org),
                wallet: apk(wallet),
                payment: apk(&payment),
                proposer: kp(proposer),
                payer: kp(&payer),
                system_program: anchor_lang::system_program::ID,
            },
            tr::instruction::ProposePayment { args },
            vec![],
        )],
    )?;
    Ok(payment)
}

fn voucher(payment: &Pubkey, i: u8) -> Pubkey {
    pda(&[b"voucher", payment.as_ref(), &[i]])
}

fn execute(
    ctx: &mut DWalletTestContext,
    o: &Org,
    wallet: &Pubkey,
    dwallet: &Pubkey,
    payment: &Pubkey,
    blockhash: [u8; 32],
    btc_inputs: Vec<tr::BtcInputArg>,
) -> Result<(), String> {
    let (cpi_authority, bump) = ctx.cpi_authority_for(&pk(&tr::ID));
    let count = if btc_inputs.is_empty() { 1 } else { btc_inputs.len() };
    let extra = (0..count)
        .map(|i| AccountMeta::new(voucher(payment, i as u8), false))
        .collect();
    let payer = ctx.clone_payer();
    let coordinator = ctx.coordinator_pda;
    let dwallet_program = ctx.dwallet_program_id;
    send(
        ctx,
        &[],
        &[ix(
            tr::accounts::ExecutePayment {
                org: apk(&o.org),
                wallet: apk(wallet),
                payment: apk(payment),
                dwallet: apk(dwallet),
                coordinator: apk(&coordinator),
                program: tr::ID,
                cpi_authority: apk(&cpi_authority),
                dwallet_program: apk(&dwallet_program),
                payer: kp(&payer),
                system_program: anchor_lang::system_program::ID,
            },
            tr::instruction::ExecutePayment {
                args: tr::ExecuteArgs { cpi_authority_bump: bump, solana_blockhash: blockhash, btc_inputs },
            },
            extra,
        )],
    )
}

fn decide_with_key(ctx: &mut DWalletTestContext, o: &Org, member: &Keypair, payment: &Pubkey, approve: bool) -> Result<(), String> {
    send(
        ctx,
        &[member],
        &[ix(
            tr::accounts::DecideWithKey { org: apk(&o.org), payment: apk(payment), member: kp(member) },
            tr::instruction::DecideWithKey { approve },
            vec![],
        )],
    )
}

/// A WebAuthn assertion by `key` over `challenge`, as a browser makes it,
/// with the secp256r1 precompile instruction that checks it.
fn passkey_instructions(
    o: &Org,
    key: &p256::ecdsa::SigningKey,
    member_index: u8,
    payment: &Pubkey,
    challenge: [u8; 32],
    approve: bool,
) -> Vec<Instruction> {
    passkey_then(key, challenge, |client_data_json| {
        ix(
            tr::accounts::DecideWithPasskey {
                org: apk(&o.org),
                payment: apk(payment),
                instructions: apk(&Pubkey::new_from_array(solana_instructions_sysvar_id())),
            },
            tr::instruction::DecideWithPasskey { member_index, approve, client_data_json },
            vec![],
        )
    })
}

fn passkey_cancel_instructions(
    o: &Org,
    key: &p256::ecdsa::SigningKey,
    member_index: u8,
    payment: &Pubkey,
    challenge: [u8; 32],
) -> Vec<Instruction> {
    passkey_then(key, challenge, |client_data_json| {
        ix(
            tr::accounts::DecideWithPasskey {
                org: apk(&o.org),
                payment: apk(payment),
                instructions: apk(&Pubkey::new_from_array(solana_instructions_sysvar_id())),
            },
            tr::instruction::CancelWithPasskey { member_index, client_data_json },
            vec![],
        )
    })
}

/// A WebAuthn assertion by `key` over `challenge`, as a browser makes it:
/// the secp256r1 precompile instruction that checks it, then `then`.
fn passkey_then(
    key: &p256::ecdsa::SigningKey,
    challenge: [u8; 32],
    then: impl FnOnce(Vec<u8>) -> Instruction,
) -> Vec<Instruction> {
    use base64::Engine;
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(challenge);
    let client_data = format!(
        r#"{{"type":"webauthn.get","challenge":"{encoded}","origin":"https://console.example","crossOrigin":false}}"#
    );
    let mut authenticator_data = vec![7u8; 32]; // RP id hash
    authenticator_data.push(0x05); // user present + user verified
    authenticator_data.extend_from_slice(&[0, 0, 0, 1]); // counter
    let mut message = authenticator_data.clone();
    message.extend_from_slice(&Sha256::digest(client_data.as_bytes()));

    use p256::ecdsa::signature::Signer as _;
    let signature: p256::ecdsa::Signature = key.sign(&message);
    let signature = signature.normalize_s().unwrap_or(signature);
    let public_key = key.verifying_key().to_encoded_point(true);

    let public_key_offset: u16 = 16;
    let signature_offset: u16 = public_key_offset + 33;
    let message_offset: u16 = signature_offset + 64;
    let mut data = vec![1u8, 0];
    for v in [signature_offset, u16::MAX, public_key_offset, u16::MAX, message_offset, message.len() as u16, u16::MAX] {
        data.extend_from_slice(&v.to_le_bytes());
    }
    data.extend_from_slice(public_key.as_bytes());
    data.extend_from_slice(&signature.to_bytes());
    data.extend_from_slice(&message);
    let precompile = Instruction {
        program_id: pk(&tr::passkey::SECP256R1_PROGRAM_ID),
        accounts: vec![],
        data,
    };
    vec![precompile, then(client_data.into_bytes())]
}

fn solana_instructions_sysvar_id() -> [u8; 32] {
    // Sysvar1nstructions1111111111111111111111111
    bs58_decode("Sysvar1nstructions1111111111111111111111111")
}

fn bs58_decode(s: &str) -> [u8; 32] {
    const A: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let mut n = [0u8; 32];
    for c in s.bytes() {
        let mut carry = A.iter().position(|x| *x == c).unwrap() as u32;
        for b in n.iter_mut().rev() {
            carry += (*b as u32) * 58;
            *b = (carry & 0xff) as u8;
            carry >>= 8;
        }
    }
    n
}

fn keccak(data: &[u8]) -> [u8; 32] {
    use sha3::{Digest as _, Keccak256};
    Keccak256::digest(data).into()
}

/// Voucher fields (see the ika signature voucher reference).
struct Voucher {
    dwallet: [u8; 32],
    digest: [u8; 32],
    scheme: u16,
    signing_key: Option<[u8; 32]>,
}

fn read_voucher(ctx: &DWalletTestContext, address: &Pubkey) -> Voucher {
    let d = ctx.get_account_data(address).expect("voucher exists");
    assert_eq!(d[0], DISC_SIGNATURE_VOUCHER);
    Voucher {
        dwallet: d[2..34].try_into().unwrap(),
        digest: d[34..66].try_into().unwrap(),
        scheme: u16::from_le_bytes([d[130], d[131]]),
        signing_key: (d[132] == 1).then(|| d[133..165].try_into().unwrap()),
    }
}

// ═══════════════════════════════════════════════════════════════════
// Allowed, held and blocked payments
// ═══════════════════════════════════════════════════════════════════

#[test]
fn allowed_solana_payment_is_signed_for_the_exact_transfer() {
    let (mut ctx, o) = setup();
    let amount = LAMPORTS_PER_SOL / 2; // under the 1 SOL approval threshold
    let payment = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, amount)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_READY);
    assert_eq!(p.rule_index, tr::rules::NO_RULE);

    let blockhash = [77u8; 32];
    execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &payment, blockhash, vec![]).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_SIGNING);

    let expected = tr::messages::solana_transfer_message(&o.sol_key, &SOL_RECIPIENT, amount as u64, &blockhash);
    let v = read_voucher(&ctx, &voucher(&payment, 0));
    assert_eq!(v.digest, keccak(&expected));
    assert_eq!(v.dwallet, o.sol_dwallet.to_bytes());
    assert_eq!(v.scheme, 5);
    assert_eq!(v.signing_key, Some(o.request_key));

    // A payment is signed once.
    expect_error(
        execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &payment, [78u8; 32], vec![]),
        err_code(tr::TreasuryError::NotReady),
    );
}

#[test]
fn large_payment_waits_for_a_second_approver_by_passkey() {
    let (mut ctx, o) = setup();
    // 0.5 ETH: over the 0.1 ETH threshold, under the 1 ETH limit.
    let payment = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, WEI_PER_ETH / 2)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_NEEDS_APPROVAL);
    assert_eq!(p.approvals_needed, 2);
    assert_eq!(p.approvals.count_ones(), 1, "the request counts as the proposer's approval");
    assert_eq!(&p.rule_name[..26], b"Large payments need 2 of 3");

    // Not ready yet.
    expect_error(
        execute(&mut ctx, &o, &o.k1_wallet, &o.k1_dwallet, &payment, [0; 32], vec![]),
        err_code(tr::TreasuryError::NotReady),
    );

    // Bob approves on his phone with his passkey.
    let challenge = tr::decision_challenge(&apk(&payment), true);
    let ixs = passkey_instructions(&o, &o.bob_passkey, 1, &payment, challenge, true);
    send(&mut ctx, &[], &ixs).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_READY);

    execute(&mut ctx, &o, &o.k1_wallet, &o.k1_dwallet, &payment, [0; 32], vec![]).unwrap();
    let w: tr::OrgWallet = read(&ctx, &o.k1_wallet);
    assert_eq!(w.eth_nonce, 1, "the program assigns Ethereum nonces");
    let expected = tr::messages::eth_transfer_message(&tr::messages::EthTransfer {
        chain_id: 11155111,
        nonce: 0,
        max_priority_fee_per_gas: 1_000_000_000,
        max_fee_per_gas: 30_000_000_000,
        gas_limit: 21_000,
        to: ETH_RECIPIENT,
        value: WEI_PER_ETH / 2,
    });
    let v = read_voucher(&ctx, &voucher(&payment, 0));
    assert_eq!(v.digest, keccak(&expected));
    assert_eq!(v.scheme, 0);
}

#[test]
fn payment_to_unknown_recipient_is_blocked_with_the_rule_name() {
    let (mut ctx, o) = setup();
    let stranger = [0xcdu8; 20];
    let payment = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_ETHEREUM, &stranger, 1000)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 0);
    assert_eq!(&p.rule_name[..24], b"Approved recipients only");
    expect_error(
        execute(&mut ctx, &o, &o.k1_wallet, &o.k1_dwallet, &payment, [0; 32], vec![]),
        err_code(tr::TreasuryError::NotReady),
    );
    expect_error(
        decide_with_key(&mut ctx, &o, &o.bob, &payment, true),
        err_code(tr::TreasuryError::NotAwaitingApproval),
    );
}

#[test]
fn payment_over_the_limit_is_blocked() {
    let (mut ctx, o) = setup();
    let payment = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 11 * LAMPORTS_PER_SOL)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(&p.rule_name[..17], b"Per-payment limit");
}

#[test]
fn rule_order_decides_first_match() {
    let (mut ctx, o) = setup();
    // Over the limit AND to an unknown recipient: the first rule wins.
    let payment = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &[1u8; 32], 11 * LAMPORTS_PER_SOL)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.rule_index, 0);
}

#[test]
fn bitcoin_payment_signs_every_input() {
    let (mut ctx, o) = setup();
    let payment = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_BITCOIN, &btc_recipient_script(), 300_000)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_READY);
    let inputs = vec![
        tr::BtcInputArg { txid: [1u8; 32], vout: 0, value: 200_000 },
        tr::BtcInputArg { txid: [2u8; 32], vout: 1, value: 150_000 },
    ];
    // Too little money.
    expect_error(
        execute(&mut ctx, &o, &o.k1_wallet, &o.k1_dwallet, &payment, [0; 32], inputs[..1].to_vec()),
        err_code(tr::TreasuryError::InsufficientFunds),
    );
    execute(&mut ctx, &o, &o.k1_wallet, &o.k1_dwallet, &payment, [0; 32], inputs).unwrap();
    for i in 0..2 {
        let v = read_voucher(&ctx, &voucher(&payment, i));
        assert_eq!(v.scheme, 2);
    }
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.btc_change, 350_000 - 300_000 - 2_000);
}

// ═══════════════════════════════════════════════════════════════════
// Who may do what
// ═══════════════════════════════════════════════════════════════════

#[test]
fn outsiders_and_auditors_cannot_pay_or_approve() {
    let (mut ctx, o) = setup();
    let outsider = ctx.new_funded_keypair();
    expect_error(
        propose(&mut ctx, &o, &outsider, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 1)).map(|_| ()),
        err_code(tr::TreasuryError::UnknownMember),
    );
    expect_error(
        propose(&mut ctx, &o, &o.auditor, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 1)).map(|_| ()),
        err_code(tr::TreasuryError::NotAllowedForRole),
    );
    let payment = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, WEI_PER_ETH / 2)).unwrap();
    expect_error(
        decide_with_key(&mut ctx, &o, &o.auditor, &payment, true),
        err_code(tr::TreasuryError::NotAllowedForRole),
    );
    expect_error(
        decide_with_key(&mut ctx, &o, &o.admin, &payment, true),
        err_code(tr::TreasuryError::AlreadyDecided),
    );
    // Only admins change rules.
    expect_error(
        admin_action(&mut ctx, &o, &o.bob, tr::instruction::SetRules { new_rules: vec![] }),
        err_code(tr::TreasuryError::NotAllowedForRole),
    );
}

#[test]
fn passkey_approval_for_another_payment_is_refused() {
    let (mut ctx, o) = setup();
    let first = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, WEI_PER_ETH / 2)).unwrap();
    let second = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, WEI_PER_ETH / 2)).unwrap();
    // An assertion made for the first payment, sent for the second.
    let challenge = tr::decision_challenge(&apk(&first), true);
    let ixs = passkey_instructions(&o, &o.bob_passkey, 1, &second, challenge, true);
    expect_error(send(&mut ctx, &[], &ixs), err_code(tr::TreasuryError::ChallengeMismatch));
    // An approval assertion cannot be used to reject.
    let ixs = passkey_instructions(&o, &o.bob_passkey, 1, &first, challenge, false);
    expect_error(send(&mut ctx, &[], &ixs), err_code(tr::TreasuryError::ChallengeMismatch));
    // Carol has no passkey: Bob's assertion does not count for her.
    let ixs = passkey_instructions(&o, &o.bob_passkey, 2, &first, challenge, true);
    expect_error(send(&mut ctx, &[], &ixs), err_code(tr::TreasuryError::PasskeyMismatch));
}

#[test]
fn two_rejections_reject_a_held_payment() {
    let (mut ctx, o) = setup();
    let payment = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, WEI_PER_ETH / 2)).unwrap();
    decide_with_key(&mut ctx, &o, &o.bob, &payment, false).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_NEEDS_APPROVAL);
    decide_with_key(&mut ctx, &o, &o.carol, &payment, false).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_REJECTED);
}

#[test]
fn a_payment_cannot_use_another_wallets_dwallet() {
    let (mut ctx, o) = setup();
    let payment = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 1000)).unwrap();
    expect_error(
        execute(&mut ctx, &o, &o.sol_wallet, &o.k1_dwallet, &payment, [1; 32], vec![]),
        err_code(tr::TreasuryError::WrongWallet),
    );
    // And a payment cannot name a wallet for the wrong chain.
    expect_error(
        propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, 1)).map(|_| ()),
        err_code(tr::TreasuryError::WrongChain),
    );
}

#[test]
fn only_the_dwallet_owner_can_register_it() {
    let (mut ctx, o) = setup();
    let someone = ctx.new_funded_keypair();
    let dwallet = ctx.create_dwallet(&keypair_pubkey(&someone), CURVE_CURVE25519, 32, &[44u8; 32]);
    let wallet = pda(&[b"wallet", dwallet.as_ref()]);
    let payer = ctx.clone_payer();
    let result = send(
        &mut ctx,
        &[&o.admin],
        &[ix(
            tr::accounts::RegisterWallet {
                org: apk(&o.org),
                wallet: apk(&wallet),
                dwallet: apk(&dwallet),
                dwallet_owner: kp(&o.admin),
                admin: kp(&o.admin),
                payer: kp(&payer),
                system_program: anchor_lang::system_program::ID,
            },
            tr::instruction::RegisterWallet {},
            vec![],
        )],
    );
    expect_error(result, err_code(tr::TreasuryError::NotDWalletOwner));
}

#[test]
fn too_high_fees_are_refused() {
    let (mut ctx, o) = setup();
    let mut args = propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, 1000);
    args.eth_max_fee_per_gas = 1_000_000_000_000; // 1,000 gwei * 21,000 = 0.021 ETH
    expect_error(
        propose(&mut ctx, &o, &o.admin, &o.k1_wallet, args).map(|_| ()),
        err_code(tr::TreasuryError::FeeTooHigh),
    );
    // The gas limit is bounded, and the fee cap counts the whole gas limit:
    // 250,000 gas at 30 gwei is 0.0075 ETH, over the 0.005 ETH cap.
    for gas in [0, tr::ETH_MAX_GAS + 1, 250_000] {
        let mut args = propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, 1000);
        args.eth_gas_limit = gas;
        expect_error(
            propose(&mut ctx, &o, &o.admin, &o.k1_wallet, args).map(|_| ()),
            err_code(tr::TreasuryError::FeeTooHigh),
        );
    }
    // A transfer that needs more gas than the old fixed 21,000 is accepted
    // while its whole fee stays under the cap.
    let mut args = propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, 1000);
    args.eth_gas_limit = 250_000;
    args.eth_max_fee_per_gas = 10_000_000_000;
    let payment = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, args).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_READY);
    assert_eq!(p.eth_gas_limit, 250_000);

    let mut args = propose_args(tr::CHAIN_BITCOIN, &btc_recipient_script(), 10_000);
    args.btc_fee = 60_000;
    expect_error(
        propose(&mut ctx, &o, &o.admin, &o.k1_wallet, args).map(|_| ()),
        err_code(tr::TreasuryError::FeeTooHigh),
    );
}

// ═══════════════════════════════════════════════════════════════════
// Freeze
// ═══════════════════════════════════════════════════════════════════

#[test]
fn freeze_blocks_payments_and_approvals_until_an_admin_unfreezes() {
    let (mut ctx, o) = setup();
    let held = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, WEI_PER_ETH / 2)).unwrap();
    let ready = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 1000)).unwrap();

    // An approver can freeze.
    admin_action(&mut ctx, &o, &o.bob, tr::instruction::Freeze {}).unwrap();

    let blocked = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 1000)).unwrap();
    let p: tr::Payment = read(&ctx, &blocked);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(&p.rule_name[..19], b"Payments are frozen");
    expect_error(decide_with_key(&mut ctx, &o, &o.carol, &held, true), err_code(tr::TreasuryError::Frozen));
    expect_error(
        execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &ready, [1; 32], vec![]),
        err_code(tr::TreasuryError::Frozen),
    );

    // Only an admin can unfreeze.
    expect_error(
        admin_action(&mut ctx, &o, &o.bob, tr::instruction::Unfreeze {}),
        err_code(tr::TreasuryError::NotAllowedForRole),
    );
    admin_action(&mut ctx, &o, &o.admin, tr::instruction::Unfreeze {}).unwrap();
    execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &ready, [1; 32], vec![]).unwrap();
}

// ═══════════════════════════════════════════════════════════════════
// Time lock
// ═══════════════════════════════════════════════════════════════════

const HOUR: u32 = 3600;

fn time_lock_rule(delay_seconds: u32) -> tr::Rule {
    tr::Rule {
        kind: tr::rules::KIND_AMOUNT_ABOVE,
        chains: 0b111,
        outcome: tr::rules::OUTCOME_TIME_LOCK,
        approvals: 0,
        delay_seconds,
        period_seconds: 0,
        // Over 0.5 SOL, 0.05 ETH or 0.005 BTC.
        limits: [LAMPORTS_PER_SOL / 2, WEI_PER_ETH / 20, 500_000],
        name: name("Wait an hour on large payments"),
    }
}

/// Add a rule after the existing ones.
fn add_rule(ctx: &mut DWalletTestContext, o: &Org, rule: tr::Rule) -> Result<(), String> {
    let org: tr::Org = read(ctx, &o.org);
    let mut rules: Vec<tr::Rule> = org.rules[..org.rule_count as usize].to_vec();
    rules.push(rule);
    admin_action(ctx, o, &o.admin, tr::instruction::SetRules { new_rules: rules })
}

fn now(ctx: &DWalletTestContext) -> i64 {
    ctx.svm.get_sysvar::<anchor_lang::prelude::Clock>().unix_timestamp
}

fn advance_clock(ctx: &mut DWalletTestContext, seconds: i64) {
    let mut clock = ctx.svm.get_sysvar::<anchor_lang::prelude::Clock>();
    clock.unix_timestamp += seconds;
    ctx.svm.set_sysvar(&clock);
}

fn cancel_with_key(ctx: &mut DWalletTestContext, o: &Org, member: &Keypair, payment: &Pubkey) -> Result<(), String> {
    send(
        ctx,
        &[member],
        &[ix(
            tr::accounts::DecideWithKey { org: apk(&o.org), payment: apk(payment), member: kp(member) },
            tr::instruction::CancelWithKey {},
            vec![],
        )],
    )
}

#[test]
fn time_lock_starts_after_the_last_approval_and_refuses_an_early_send() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, time_lock_rule(HOUR)).unwrap();

    // 2 SOL: needs a second approval (over 1 SOL) and a time lock (over 0.5 SOL).
    let payment = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 2 * LAMPORTS_PER_SOL)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_NEEDS_APPROVAL, "a time lock adds to the other rules");
    assert_eq!(&p.rule_name[..26], b"Large payments need 2 of 3");
    assert_eq!(p.delay_seconds, HOUR);
    assert_eq!(p.delay_rule_index, 3);
    assert_eq!(&p.delay_rule_name[..30], b"Wait an hour on large payments");
    assert_eq!(p.release_at, 0, "the wait has not started");

    // The wait starts at the last approval, not at the request.
    advance_clock(&mut ctx, 5000);
    decide_with_key(&mut ctx, &o, &o.carol, &payment, true).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_READY);
    assert_eq!(p.release_at, now(&ctx) + HOUR as i64);

    expect_error(
        execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &payment, [1; 32], vec![]),
        err_code(tr::TreasuryError::TimeLocked),
    );
    advance_clock(&mut ctx, HOUR as i64 - 1);
    expect_error(
        execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &payment, [2; 32], vec![]),
        err_code(tr::TreasuryError::TimeLocked),
    );
    advance_clock(&mut ctx, 1);
    execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &payment, [3; 32], vec![]).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_SIGNING);
}

#[test]
fn time_lock_applies_to_payments_the_rules_allow_at_once() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, time_lock_rule(HOUR)).unwrap();
    // 0.6 SOL: no approval needed (under 1 SOL), but over the 0.5 SOL time lock.
    let payment = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 6 * LAMPORTS_PER_SOL / 10)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_READY);
    assert_eq!(p.release_at, now(&ctx) + HOUR as i64);
    expect_error(
        execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &payment, [1; 32], vec![]),
        err_code(tr::TreasuryError::TimeLocked),
    );

    // Under every threshold: no time lock.
    let small = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 1000)).unwrap();
    let p: tr::Payment = read(&ctx, &small);
    assert_eq!(p.delay_seconds, 0);
    assert_eq!(p.delay_rule_index, tr::NO_TIME_LOCK);
    execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &small, [2; 32], vec![]).unwrap();

    // A blocked payment carries no time lock.
    let blocked = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &[1u8; 32], 6 * LAMPORTS_PER_SOL / 10)).unwrap();
    let p: tr::Payment = read(&ctx, &blocked);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.delay_seconds, 0);
}

#[test]
fn the_longest_matching_time_lock_wins() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, time_lock_rule(HOUR)).unwrap();
    let mut day = time_lock_rule(24 * HOUR);
    day.limits = [5 * LAMPORTS_PER_SOL, WEI_PER_ETH, 10_000_000];
    day.name = name("Wait a day on very large ones");
    add_rule(&mut ctx, &o, day).unwrap();

    let payment = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 6 * LAMPORTS_PER_SOL)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.delay_seconds, 24 * HOUR);
    assert_eq!(p.delay_rule_index, 4);
}

#[test]
fn an_approver_can_cancel_during_the_wait_with_a_passkey() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, time_lock_rule(HOUR)).unwrap();
    let payment = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 6 * LAMPORTS_PER_SOL / 10)).unwrap();

    // An approval assertion cannot be used to cancel.
    let wrong = tr::decision_challenge(&apk(&payment), true);
    expect_error(
        send(&mut ctx, &[], &passkey_cancel_instructions(&o, &o.bob_passkey, 1, &payment, wrong)),
        err_code(tr::TreasuryError::ChallengeMismatch),
    );

    let challenge = tr::action_challenge(&apk(&payment), b"cancel:");
    send(&mut ctx, &[], &passkey_cancel_instructions(&o, &o.bob_passkey, 1, &payment, challenge)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_CANCELLED);
    assert_eq!(p.cancelled_by, 1);

    // Never sent, even after the wait.
    advance_clock(&mut ctx, HOUR as i64);
    expect_error(
        execute(&mut ctx, &o, &o.sol_wallet, &o.sol_dwallet, &payment, [1; 32], vec![]),
        err_code(tr::TreasuryError::NotReady),
    );
    expect_error(cancel_with_key(&mut ctx, &o, &o.carol, &payment), err_code(tr::TreasuryError::NotCancellable));
}

#[test]
fn who_can_cancel_and_when() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, time_lock_rule(HOUR)).unwrap();
    let waiting = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 6 * LAMPORTS_PER_SOL / 10)).unwrap();
    let held = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 2 * LAMPORTS_PER_SOL)).unwrap();

    let outsider = ctx.new_funded_keypair();
    expect_error(cancel_with_key(&mut ctx, &o, &outsider, &waiting), err_code(tr::TreasuryError::UnknownMember));
    expect_error(cancel_with_key(&mut ctx, &o, &o.auditor, &waiting), err_code(tr::TreasuryError::NotAllowedForRole));
    // A payment still waiting for approval is rejected, not cancelled.
    expect_error(cancel_with_key(&mut ctx, &o, &o.carol, &held), err_code(tr::TreasuryError::NotCancellable));

    // Cancelling works while frozen: it only ever stops a payment.
    admin_action(&mut ctx, &o, &o.bob, tr::instruction::Freeze {}).unwrap();
    cancel_with_key(&mut ctx, &o, &o.carol, &waiting).unwrap();
    let p: tr::Payment = read(&ctx, &waiting);
    assert_eq!(p.status, tr::STATUS_CANCELLED);
    assert_eq!(p.cancelled_by, 2);
}

#[test]
fn time_lock_rules_are_checked() {
    let (mut ctx, o) = setup();
    for bad in [59, 7 * 24 * HOUR + 1] {
        expect_error(add_rule(&mut ctx, &o, time_lock_rule(bad)), err_code(tr::TreasuryError::InvalidRule));
    }
    let mut not_a_lock = time_lock_rule(HOUR);
    not_a_lock.outcome = tr::rules::OUTCOME_BLOCK;
    expect_error(add_rule(&mut ctx, &o, not_a_lock), err_code(tr::TreasuryError::InvalidRule));
    add_rule(&mut ctx, &o, time_lock_rule(60)).unwrap();
    add_rule(&mut ctx, &o, time_lock_rule(7 * 24 * HOUR)).unwrap();
}

// ── Spending limits ──

const DAY: u32 = 24 * HOUR;
const SOL: u128 = LAMPORTS_PER_SOL;

/// At most 3 SOL and 0.3 ETH per period. Bitcoin is not covered.
fn spending_rule(period_seconds: u32) -> tr::Rule {
    tr::Rule {
        kind: tr::rules::KIND_EVERY_PAYMENT,
        chains: 0b011,
        outcome: tr::rules::OUTCOME_SPENDING_LIMIT,
        approvals: 0,
        delay_seconds: 0,
        period_seconds,
        limits: [3 * SOL, 3 * WEI_PER_ETH / 10, 0],
        name: name("At most 3 SOL a day"),
    }
}

fn pay_sol(ctx: &mut DWalletTestContext, o: &Org, amount: u128) -> tr::Payment {
    let payment = propose(ctx, o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, amount)).unwrap();
    read(ctx, &payment)
}

/// What the spending limit (rule 3) has counted on Solana.
fn spent_sol(ctx: &DWalletTestContext, o: &Org) -> u128 {
    let org: tr::Org = read(ctx, &o.org);
    org.spending[3].spent[0]
}

#[test]
fn spending_limit_blocks_once_the_period_total_is_reached() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(DAY)).unwrap();
    let start = now(&ctx);

    // Three payments of 0.9 SOL are each under every other rule.
    for _ in 0..3 {
        let p = pay_sol(&mut ctx, &o, 9 * SOL / 10);
        assert_eq!(p.status, tr::STATUS_READY);
        assert_eq!(p.spend_mask, 0b1000);
    }
    assert_eq!(spent_sol(&ctx, &o), 27 * SOL / 10);

    // A fourth would take the day's total to 3.1 SOL: blocked, naming the
    // rule, what is left and when the period ends.
    let p = pay_sol(&mut ctx, &o, 4 * SOL / 10);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 3);
    assert_eq!(p.rule_name, name("At most 3 SOL a day"));
    assert_eq!(p.limit_left, 3 * SOL / 10);
    assert_eq!(p.limit_resets_at, start + DAY as i64);
    assert_eq!(p.spend_mask, 0);
    // A blocked payment does not count.
    assert_eq!(spent_sol(&ctx, &o), 27 * SOL / 10);

    // Exactly what is left is still allowed.
    assert_eq!(pay_sol(&mut ctx, &o, 3 * SOL / 10).status, tr::STATUS_READY);
    assert_eq!(pay_sol(&mut ctx, &o, 1).status, tr::STATUS_BLOCKED);

    // Each network has its own total: Ethereum is untouched, Bitcoin has no limit.
    let eth = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_ETHEREUM, &ETH_RECIPIENT, WEI_PER_ETH / 20)).unwrap();
    let p: tr::Payment = read(&ctx, &eth);
    assert_eq!(p.status, tr::STATUS_READY);
    let btc = propose(&mut ctx, &o, &o.admin, &o.k1_wallet, propose_args(tr::CHAIN_BITCOIN, &btc_recipient_script(), 500_000)).unwrap();
    let p: tr::Payment = read(&ctx, &btc);
    assert_eq!(p.status, tr::STATUS_READY);
    assert_eq!(p.spend_mask, 0);
}

#[test]
fn a_new_spending_period_starts_with_the_first_payment_after_the_old_one_ends() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(DAY)).unwrap();
    for _ in 0..3 {
        pay_sol(&mut ctx, &o, 9 * SOL / 10);
    }
    // One second before the period ends, the limit still holds.
    advance_clock(&mut ctx, DAY as i64 - 1);
    assert_eq!(pay_sol(&mut ctx, &o, 9 * SOL / 10).status, tr::STATUS_BLOCKED);
    // Once it has ended, the next payment starts a new period from zero.
    advance_clock(&mut ctx, 1);
    let restart = now(&ctx);
    assert_eq!(pay_sol(&mut ctx, &o, 9 * SOL / 10).status, tr::STATUS_READY);
    let org: tr::Org = read(&ctx, &o.org);
    assert_eq!(org.spending[3].started_at[0], restart);
    assert_eq!(org.spending[3].spent[0], 9 * SOL / 10);
}

#[test]
fn payments_waiting_for_approval_count_and_a_rejection_gives_the_amount_back() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(DAY)).unwrap();

    // 2 SOL needs a second approval. It counts from the request.
    let held = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 2 * SOL)).unwrap();
    let p: tr::Payment = read(&ctx, &held);
    assert_eq!(p.status, tr::STATUS_NEEDS_APPROVAL);
    assert_eq!(spent_sol(&ctx, &o), 2 * SOL);
    assert_eq!(pay_sol(&mut ctx, &o, 9 * SOL / 10).status, tr::STATUS_READY);
    assert_eq!(pay_sol(&mut ctx, &o, 5 * SOL / 10).status, tr::STATUS_BLOCKED);

    // One rejection does not settle it; the second does, and gives 2 SOL back.
    decide_with_key(&mut ctx, &o, &o.bob, &held, false).unwrap();
    assert_eq!(spent_sol(&ctx, &o), 29 * SOL / 10);
    decide_with_key(&mut ctx, &o, &o.carol, &held, false).unwrap();
    let p: tr::Payment = read(&ctx, &held);
    assert_eq!(p.status, tr::STATUS_REJECTED);
    assert_eq!(spent_sol(&ctx, &o), 9 * SOL / 10);
    assert_eq!(pay_sol(&mut ctx, &o, 5 * SOL / 10).status, tr::STATUS_READY);
}

#[test]
fn cancelling_gives_the_amount_back_but_only_once_and_only_in_the_same_period() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(DAY)).unwrap();
    add_rule(&mut ctx, &o, time_lock_rule(2 * DAY)).unwrap();

    // 0.9 SOL waits out a time lock. Bob cancels with his passkey.
    let first = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 9 * SOL / 10)).unwrap();
    let second = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 8 * SOL / 10)).unwrap();
    assert_eq!(spent_sol(&ctx, &o), 17 * SOL / 10);
    let challenge = tr::action_challenge(&apk(&first), b"cancel:");
    send(&mut ctx, &[], &passkey_cancel_instructions(&o, &o.bob_passkey, 1, &first, challenge)).unwrap();
    assert_eq!(spent_sol(&ctx, &o), 8 * SOL / 10);
    expect_error(cancel_with_key(&mut ctx, &o, &o.carol, &first), err_code(tr::TreasuryError::NotCancellable));
    assert_eq!(spent_sol(&ctx, &o), 8 * SOL / 10);

    // A day later a new period has started. Cancelling the old payment
    // must not lower the new period's total.
    advance_clock(&mut ctx, DAY as i64);
    assert_eq!(pay_sol(&mut ctx, &o, 6 * SOL / 10).status, tr::STATUS_READY);
    assert_eq!(spent_sol(&ctx, &o), 6 * SOL / 10);
    cancel_with_key(&mut ctx, &o, &o.carol, &second).unwrap();
    assert_eq!(spent_sol(&ctx, &o), 6 * SOL / 10);
}

#[test]
fn saving_the_rules_again_keeps_the_running_total() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(DAY)).unwrap();
    add_rule(&mut ctx, &o, time_lock_rule(HOUR)).unwrap();
    let waiting = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 9 * SOL / 10)).unwrap();
    pay_sol(&mut ctx, &o, 9 * SOL / 10);

    // The admin lowers the limit to 2 SOL and moves the rule to the top. The
    // total so far (1.8 SOL) is kept, so 0.3 SOL more is over the new limit.
    let org: tr::Org = read(&ctx, &o.org);
    let mut rules: Vec<tr::Rule> = org.rules[..org.rule_count as usize].to_vec();
    let mut limit = rules.remove(3);
    limit.limits[0] = 2 * SOL;
    rules.insert(0, limit);
    admin_action(&mut ctx, &o, &o.admin, tr::instruction::SetRules { new_rules: rules.clone() }).unwrap();
    let org: tr::Org = read(&ctx, &o.org);
    assert_eq!(org.spending[0].spent[0], 18 * SOL / 10);
    assert_eq!(org.spending[3].spent[0], 0);
    let p = pay_sol(&mut ctx, &o, 3 * SOL / 10);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 0);
    assert_eq!(p.limit_left, 2 * SOL / 10);

    // A payment requested under the old rules gives nothing back when
    // cancelled: the limit only ever errs on the strict side.
    cancel_with_key(&mut ctx, &o, &o.carol, &waiting).unwrap();
    let org: tr::Org = read(&ctx, &o.org);
    assert_eq!(org.spending[0].spent[0], 18 * SOL / 10);

    // Changing the period makes it a new limit, starting from zero.
    rules[0].period_seconds = 7 * DAY;
    admin_action(&mut ctx, &o, &o.admin, tr::instruction::SetRules { new_rules: rules }).unwrap();
    let org: tr::Org = read(&ctx, &o.org);
    assert_eq!(org.spending[0].spent[0], 0);
    assert_eq!(org.spending[0].started_at[0], 0);
}

#[test]
fn spending_limits_come_after_the_rules_that_block() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(DAY)).unwrap();

    // Blocked by the first rule: the recipient is not on the list. Not counted.
    let stranger = [7u8; 32];
    let payment = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &stranger, SOL / 2)).unwrap();
    let p: tr::Payment = read(&ctx, &payment);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 0);
    assert_eq!(spent_sol(&ctx, &o), 0);

    // One payment bigger than a whole period's limit: blocked by the
    // spending limit, with no period running yet.
    let p = pay_sol(&mut ctx, &o, 4 * SOL);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 3);
    assert_eq!(p.limit_left, 3 * SOL);
    assert_eq!(p.limit_resets_at, 0);

    // While frozen nothing is counted either.
    admin_action(&mut ctx, &o, &o.bob, tr::instruction::Freeze {}).unwrap();
    assert_eq!(pay_sol(&mut ctx, &o, SOL / 2).status, tr::STATUS_BLOCKED);
    assert_eq!(spent_sol(&ctx, &o), 0);
}

fn set_clock(ctx: &mut DWalletTestContext, unix_timestamp: i64) {
    let seconds = unix_timestamp - now(ctx);
    advance_clock(ctx, seconds);
}

#[test]
fn a_calendar_day_limit_resets_at_midnight_utc() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(tr::rules::PERIOD_CALENDAR_DAY)).unwrap();
    // Thursday 3 December 2026, 23:00 UTC.
    let midnight = 1_796_256_000;
    set_clock(&mut ctx, midnight + 23 * HOUR as i64);
    for _ in 0..3 {
        assert_eq!(pay_sol(&mut ctx, &o, 9 * SOL / 10).status, tr::STATUS_READY);
    }
    // The period is the calendar day, not 24 hours from the first payment.
    let org: tr::Org = read(&ctx, &o.org);
    assert_eq!(org.spending[3].started_at[0], midnight);
    let p = pay_sol(&mut ctx, &o, 9 * SOL / 10);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.limit_left, 3 * SOL / 10);
    assert_eq!(p.limit_resets_at, midnight + DAY as i64);

    // One second before midnight it still holds; at midnight a new day starts.
    set_clock(&mut ctx, midnight + DAY as i64 - 1);
    assert_eq!(pay_sol(&mut ctx, &o, 9 * SOL / 10).status, tr::STATUS_BLOCKED);
    set_clock(&mut ctx, midnight + DAY as i64);
    assert_eq!(pay_sol(&mut ctx, &o, 9 * SOL / 10).status, tr::STATUS_READY);
    let org: tr::Org = read(&ctx, &o.org);
    assert_eq!(org.spending[3].started_at[0], midnight + DAY as i64);
    assert_eq!(org.spending[3].spent[0], 9 * SOL / 10);
}

#[test]
fn calendar_week_and_month_limits_end_on_monday_and_on_the_first() {
    // Thursday 3 December 2026, 15:00 UTC.
    let thursday = 1_796_256_000 + 15 * HOUR as i64;
    let monday = 1_796_256_000 + 4 * DAY as i64; // 7 December
    let january = 1_796_256_000 + 29 * DAY as i64; // 1 January 2027

    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(tr::rules::PERIOD_CALENDAR_WEEK)).unwrap();
    set_clock(&mut ctx, thursday);
    pay_sol(&mut ctx, &o, 9 * SOL / 10);
    let p = pay_sol(&mut ctx, &o, 3 * SOL);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.limit_resets_at, monday);
    set_clock(&mut ctx, monday);
    assert_eq!(pay_sol(&mut ctx, &o, 9 * SOL / 10).status, tr::STATUS_READY);
    assert_eq!(spent_sol(&ctx, &o), 9 * SOL / 10);

    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(tr::rules::PERIOD_CALENDAR_MONTH)).unwrap();
    set_clock(&mut ctx, thursday);
    pay_sol(&mut ctx, &o, 9 * SOL / 10);
    let p = pay_sol(&mut ctx, &o, 3 * SOL);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.limit_resets_at, january);
    // A week later it is still December: the total carries on.
    set_clock(&mut ctx, thursday + 7 * DAY as i64);
    pay_sol(&mut ctx, &o, 9 * SOL / 10);
    assert_eq!(spent_sol(&ctx, &o), 18 * SOL / 10);
    set_clock(&mut ctx, january);
    pay_sol(&mut ctx, &o, 9 * SOL / 10);
    assert_eq!(spent_sol(&ctx, &o), 9 * SOL / 10);
}

#[test]
fn a_cancelled_payment_gives_back_only_within_its_calendar_day() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(tr::rules::PERIOD_CALENDAR_DAY)).unwrap();
    add_rule(&mut ctx, &o, time_lock_rule(2 * DAY)).unwrap();
    let midnight = 1_796_256_000;
    set_clock(&mut ctx, midnight + 10 * HOUR as i64);
    let first = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 9 * SOL / 10)).unwrap();
    let second = propose(&mut ctx, &o, &o.admin, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, 8 * SOL / 10)).unwrap();
    cancel_with_key(&mut ctx, &o, &o.carol, &first).unwrap();
    assert_eq!(spent_sol(&ctx, &o), 8 * SOL / 10);
    // The next day has its own total: yesterday's payment gives nothing back to it.
    set_clock(&mut ctx, midnight + DAY as i64 + HOUR as i64);
    pay_sol(&mut ctx, &o, 6 * SOL / 10);
    cancel_with_key(&mut ctx, &o, &o.carol, &second).unwrap();
    assert_eq!(spent_sol(&ctx, &o), 6 * SOL / 10);
}

#[test]
fn spending_limit_rules_are_checked() {
    let (mut ctx, o) = setup();
    let invalid = err_code(tr::TreasuryError::InvalidRule);
    // 1, 2 and 3 name calendar periods; anything else under a minute is refused.
    for bad in [0, 4, 59, 30 * DAY + 1] {
        expect_error(add_rule(&mut ctx, &o, spending_rule(bad)), invalid);
    }
    // A covered network needs a limit above zero.
    let mut no_limit = spending_rule(DAY);
    no_limit.chains = 0b111;
    expect_error(add_rule(&mut ctx, &o, no_limit), invalid);
    // It counts every payment, not only large ones.
    let mut wrong_kind = spending_rule(DAY);
    wrong_kind.kind = tr::rules::KIND_AMOUNT_ABOVE;
    expect_error(add_rule(&mut ctx, &o, wrong_kind), invalid);
    // Other rules have no period.
    let mut not_a_limit = spending_rule(DAY);
    not_a_limit.outcome = tr::rules::OUTCOME_BLOCK;
    expect_error(add_rule(&mut ctx, &o, not_a_limit), invalid);
    add_rule(&mut ctx, &o, spending_rule(60)).unwrap();
    add_rule(&mut ctx, &o, spending_rule(30 * DAY)).unwrap();
}

// ── Limits per person ──

/// Bob is member 1: a personal limit stores his index plus one.
const FOR_BOB: u8 = 2;

fn pay_sol_as(ctx: &mut DWalletTestContext, o: &Org, who: &Keypair, amount: u128) -> tr::Payment {
    let payment = propose(ctx, o, who, &o.sol_wallet, propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, amount)).unwrap();
    read(ctx, &payment)
}

#[test]
fn a_personal_single_payment_limit_applies_only_to_that_member() {
    let (mut ctx, o) = setup();
    add_rule(
        &mut ctx,
        &o,
        tr::Rule {
            kind: tr::rules::KIND_AMOUNT_ABOVE,
            chains: 0b001,
            outcome: tr::rules::OUTCOME_BLOCK,
            approvals: FOR_BOB,
            delay_seconds: 0,
            period_seconds: 0,
            limits: [SOL / 2, 0, 0],
            name: name("Founder: 0.5 SOL per payment"),
        },
    )
    .unwrap();

    // Bob is over his own limit; the same payment from the admin goes through.
    let p = pay_sol_as(&mut ctx, &o, &o.bob, 6 * SOL / 10);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 3);
    assert_eq!(p.rule_name, name("Founder: 0.5 SOL per payment"));
    assert_eq!(pay_sol_as(&mut ctx, &o, &o.admin, 6 * SOL / 10).status, tr::STATUS_READY);
    assert_eq!(pay_sol_as(&mut ctx, &o, &o.carol, 6 * SOL / 10).status, tr::STATUS_READY);
    assert_eq!(pay_sol_as(&mut ctx, &o, &o.bob, 4 * SOL / 10).status, tr::STATUS_READY);
}

#[test]
fn a_personal_spending_limit_counts_only_that_members_requests() {
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(DAY)).unwrap(); // rule 3: 3 SOL a day, everyone
    let mut bobs = spending_rule(DAY);
    bobs.approvals = FOR_BOB;
    bobs.chains = 0b001;
    bobs.limits = [SOL, 0, 0];
    bobs.name = name("Founder: 1 SOL a day");
    add_rule(&mut ctx, &o, bobs).unwrap(); // rule 4
    let spent = |ctx: &DWalletTestContext, rule: usize| {
        let org: tr::Org = read(ctx, &o.org);
        org.spending[rule].spent[0]
    };

    // Bob's request counts toward both limits; the admin's only toward everyone's.
    let p = pay_sol_as(&mut ctx, &o, &o.bob, 6 * SOL / 10);
    assert_eq!(p.status, tr::STATUS_READY);
    assert_eq!(p.spend_mask, 0b11000);
    let p = pay_sol_as(&mut ctx, &o, &o.admin, 9 * SOL / 10);
    assert_eq!(p.spend_mask, 0b01000);
    assert_eq!(spent(&ctx, 3), 15 * SOL / 10);
    assert_eq!(spent(&ctx, 4), 6 * SOL / 10);

    // Bob has 0.4 SOL left of his own limit, though everyone's has 1.5 left.
    let p = pay_sol_as(&mut ctx, &o, &o.bob, 5 * SOL / 10);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 4);
    assert_eq!(p.limit_left, 4 * SOL / 10);
    // The admin and Carol are not held to Bob's limit.
    assert_eq!(pay_sol_as(&mut ctx, &o, &o.carol, 9 * SOL / 10).status, tr::STATUS_READY);
    // Everyone's limit still binds Bob: 0.6 left of it, so his 0.4 fits and 0.7 from the admin does not.
    assert_eq!(pay_sol_as(&mut ctx, &o, &o.bob, 4 * SOL / 10).status, tr::STATUS_READY);
    let p = pay_sol_as(&mut ctx, &o, &o.admin, 7 * SOL / 10);
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 3);
    assert_eq!(spent(&ctx, 4), SOL);

    // Handing the limit to Carol starts it from zero: Bob's total is not hers.
    let org: tr::Org = read(&ctx, &o.org);
    let mut rules: Vec<tr::Rule> = org.rules[..org.rule_count as usize].to_vec();
    rules[4].approvals = 3;
    admin_action(&mut ctx, &o, &o.admin, tr::instruction::SetRules { new_rules: rules }).unwrap();
    assert_eq!(spent(&ctx, 4), 0);
    // Everyone's limit keeps its total: 0.6 + 0.9 + 0.9 + 0.4.
    assert_eq!(spent(&ctx, 3), 28 * SOL / 10);
}

#[test]
fn personal_limit_rules_are_checked() {
    let (mut ctx, o) = setup();
    let invalid = err_code(tr::TreasuryError::InvalidRule);
    let personal = |member_plus_one: u8| {
        let mut rule = spending_rule(DAY);
        rule.approvals = member_plus_one;
        rule
    };
    // Members 0 to 3 exist; member 3 is the auditor, who cannot request payments.
    expect_error(add_rule(&mut ctx, &o, personal(5)), invalid);
    expect_error(add_rule(&mut ctx, &o, personal(4)), invalid);
    add_rule(&mut ctx, &o, personal(3)).unwrap();
    // Only limits can be personal.
    let mut lock = time_lock_rule(HOUR);
    lock.approvals = FOR_BOB;
    expect_error(add_rule(&mut ctx, &o, lock), invalid);
}

// ── Limits in dollars ──

/// A millionth of a dollar is the unit dollar limits are stored in.
const USD: u128 = 1_000_000;
const SOL_USD_FEED: &str = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const ETH_USD_FEED: &str = "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";

/// Put a Pyth price account in place, as Pyth's receiver program would
/// leave it: `dollars` per coin, published `age` seconds ago.
fn set_price(ctx: &mut DWalletTestContext, owner: &Pubkey, feed: &str, dollars: i64, age: i64) -> Pubkey {
    let published = now(ctx) - age;
    let mut data = vec![34, 241, 35, 99, 157, 126, 244, 205];
    data.extend_from_slice(&[7u8; 32]);
    data.push(1);
    data.extend((0..32).map(|i| u8::from_str_radix(&feed[2 * i..2 * i + 2], 16).unwrap()));
    data.extend_from_slice(&(dollars * 100_000_000).to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    data.extend_from_slice(&(-8i32).to_le_bytes());
    data.extend_from_slice(&published.to_le_bytes());
    data.resize(134, 0);
    let address = pda(&[b"test-price", feed.as_bytes()[..32].as_ref(), owner.as_ref()]);
    ctx.svm.set_account(pubkey_to_address(&address), program_account(owner, data)).unwrap();
    address
}

fn pyth_receiver() -> Pubkey {
    pk(&tr::price::PYTH_RECEIVER)
}

/// Ask to pay SOL, handing over a price account when there is one.
fn pay_sol_priced(ctx: &mut DWalletTestContext, o: &Org, amount: u128, price: Option<&Pubkey>) -> Result<tr::Payment, String> {
    let org: tr::Org = read(ctx, &o.org);
    let payment = pda(&[b"payment", o.org.as_ref(), &org.payment_count.to_le_bytes()]);
    let payer = ctx.clone_payer();
    let extra = price.map(|p| AccountMeta::new_readonly(pubkey_to_address(p), false)).into_iter().collect();
    send(
        ctx,
        &[&o.admin],
        &[ix(
            tr::accounts::ProposePayment {
                org: apk(&o.org),
                wallet: apk(&o.sol_wallet),
                payment: apk(&payment),
                proposer: kp(&o.admin),
                payer: kp(&payer),
                system_program: anchor_lang::system_program::ID,
            },
            tr::instruction::ProposePayment { args: propose_args(tr::CHAIN_SOLANA, &SOL_RECIPIENT, amount) },
            extra,
        )],
    )?;
    Ok(read(ctx, &payment))
}

fn dollar_limit(dollars: u128) -> tr::Rule {
    tr::Rule {
        kind: tr::rules::KIND_AMOUNT_ABOVE,
        chains: 0b001,
        outcome: tr::rules::OUTCOME_BLOCK,
        approvals: 0,
        delay_seconds: tr::rules::UNIT_DOLLARS,
        period_seconds: 0,
        limits: [dollars * USD, 0, 0],
        name: name("No payment over $50"),
    }
}

fn dollar_spending_limit(dollars: u128) -> tr::Rule {
    let mut rule = spending_rule(DAY);
    rule.chains = 0b001;
    rule.delay_seconds = tr::rules::UNIT_DOLLARS;
    rule.limits = [dollars * USD, 0, 0];
    rule.name = name("At most $100 a day");
    rule
}

#[test]
fn a_dollar_limit_values_the_payment_at_the_price_handed_over() {
    let (mut ctx, o) = setup();
    set_clock(&mut ctx, 1_796_256_000);
    add_rule(&mut ctx, &o, dollar_limit(50)).unwrap(); // rule 3
    let price = set_price(&mut ctx, &pyth_receiver(), SOL_USD_FEED, 100, 30);

    // At $100 a coin, 0.4 SOL is $40 and 0.6 SOL is $60.
    assert_eq!(pay_sol_priced(&mut ctx, &o, 4 * SOL / 10, Some(&price)).unwrap().status, tr::STATUS_READY);
    let p = pay_sol_priced(&mut ctx, &o, 6 * SOL / 10, Some(&price)).unwrap();
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 3);
    assert_eq!(p.limit_resets_at, 0);

    // The same 0.6 SOL passes once the coin costs $80: it is then $48.
    let price = set_price(&mut ctx, &pyth_receiver(), SOL_USD_FEED, 80, 30);
    assert_eq!(pay_sol_priced(&mut ctx, &o, 6 * SOL / 10, Some(&price)).unwrap().status, tr::STATUS_READY);
}

#[test]
fn a_dollar_limit_blocks_when_the_price_is_missing_or_over_ten_minutes_old() {
    let (mut ctx, o) = setup();
    set_clock(&mut ctx, 1_796_256_000);
    add_rule(&mut ctx, &o, dollar_limit(50)).unwrap(); // rule 3

    // No price at all: even a tiny payment is blocked, and the payment says why.
    let p = pay_sol_priced(&mut ctx, &o, SOL / 100, None).unwrap();
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 3);
    assert_eq!(p.limit_resets_at, tr::rules::NO_PRICE);

    // Ten minutes old is used; one second more is not.
    let price = set_price(&mut ctx, &pyth_receiver(), SOL_USD_FEED, 100, 600);
    assert_eq!(pay_sol_priced(&mut ctx, &o, SOL / 100, Some(&price)).unwrap().status, tr::STATUS_READY);
    let price = set_price(&mut ctx, &pyth_receiver(), SOL_USD_FEED, 100, 601);
    let p = pay_sol_priced(&mut ctx, &o, SOL / 100, Some(&price)).unwrap();
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.limit_resets_at, tr::rules::NO_PRICE);

    // A rule that blocks earlier in the list still decides first.
    let p = pay_sol_priced(&mut ctx, &o, 11 * SOL, None).unwrap();
    assert_eq!(p.rule_index, 1);
    assert_eq!(p.limit_resets_at, 0);
}

#[test]
fn a_price_that_pyth_did_not_verify_is_refused() {
    let (mut ctx, o) = setup();
    set_clock(&mut ctx, 1_796_256_000);
    add_rule(&mut ctx, &o, dollar_limit(50)).unwrap();
    let refused = err_code(tr::TreasuryError::NotAPythPrice);

    // An account with the right contents that Pyth's program does not own:
    // anyone could have written a price of one dollar into it.
    let payer = keypair_pubkey(&ctx.clone_payer());
    let forged = set_price(&mut ctx, &payer, SOL_USD_FEED, 1, 30);
    expect_error(pay_sol_priced(&mut ctx, &o, 6 * SOL / 10, Some(&forged)).map(|_| ()), refused);
    // A real price for another coin.
    let eth = set_price(&mut ctx, &pyth_receiver(), ETH_USD_FEED, 1, 30);
    expect_error(pay_sol_priced(&mut ctx, &o, 6 * SOL / 10, Some(&eth)).map(|_| ()), refused);
}

#[test]
fn a_dollar_spending_limit_adds_up_dollars_and_gives_them_back() {
    let (mut ctx, o) = setup();
    set_clock(&mut ctx, 1_796_256_000);
    add_rule(&mut ctx, &o, dollar_spending_limit(100)).unwrap(); // rule 3
    add_rule(&mut ctx, &o, time_lock_rule(HOUR)).unwrap();
    let spent = |ctx: &DWalletTestContext| {
        let org: tr::Org = read(ctx, &o.org);
        org.spending[3].spent[0]
    };

    // 0.6 SOL at $100 counts as $60.
    let price = set_price(&mut ctx, &pyth_receiver(), SOL_USD_FEED, 100, 30);
    let first = pay_sol_priced(&mut ctx, &o, 6 * SOL / 10, Some(&price)).unwrap();
    assert_eq!(first.spend_mask, 0b1000);
    assert_eq!(first.limit_left, 60 * USD);
    assert_eq!(spent(&ctx), 60 * USD);

    // The coin doubles to $200: 0.3 SOL is now $60, over the $40 that is left.
    let price = set_price(&mut ctx, &pyth_receiver(), SOL_USD_FEED, 200, 30);
    let p = pay_sol_priced(&mut ctx, &o, 3 * SOL / 10, Some(&price)).unwrap();
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.rule_index, 3);
    assert_eq!(p.limit_left, 40 * USD);
    assert!(p.limit_resets_at > 0);
    // 0.2 SOL is $40 and fits exactly.
    assert_eq!(pay_sol_priced(&mut ctx, &o, 2 * SOL / 10, Some(&price)).unwrap().status, tr::STATUS_READY);
    assert_eq!(spent(&ctx), 100 * USD);

    // Without a price the limit cannot count the payment: blocked.
    let p = pay_sol_priced(&mut ctx, &o, SOL / 100, None).unwrap();
    assert_eq!(p.status, tr::STATUS_BLOCKED);
    assert_eq!(p.limit_resets_at, tr::rules::NO_PRICE);

    // Cancelling the first payment gives back the $60 counted for it, not
    // the $120 its 0.6 SOL is worth now.
    let org: tr::Org = read(&ctx, &o.org);
    let first_address = pda(&[b"payment", o.org.as_ref(), &(org.payment_count - 4).to_le_bytes()]);
    cancel_with_key(&mut ctx, &o, &o.carol, &first_address).unwrap();
    assert_eq!(spent(&ctx), 40 * USD);
}

#[test]
fn dollar_limit_rules_are_checked() {
    let (mut ctx, o) = setup();
    let invalid = err_code(tr::TreasuryError::InvalidRule);
    // Only limits can be in dollars, and 1 is the only mark for it.
    let mut odd = dollar_limit(50);
    odd.delay_seconds = 2;
    expect_error(add_rule(&mut ctx, &o, odd), invalid);
    let mut approval = dollar_limit(50);
    approval.outcome = tr::rules::OUTCOME_NEEDS_APPROVAL;
    approval.approvals = 2;
    expect_error(add_rule(&mut ctx, &o, approval), invalid);
    add_rule(&mut ctx, &o, dollar_limit(50)).unwrap();
    add_rule(&mut ctx, &o, dollar_spending_limit(100)).unwrap();

    // Switching a spending limit from coins to dollars starts it from zero.
    let (mut ctx, o) = setup();
    add_rule(&mut ctx, &o, spending_rule(DAY)).unwrap();
    pay_sol(&mut ctx, &o, 5 * SOL / 10);
    let org: tr::Org = read(&ctx, &o.org);
    let mut rules: Vec<tr::Rule> = org.rules[..org.rule_count as usize].to_vec();
    rules[3].delay_seconds = tr::rules::UNIT_DOLLARS;
    admin_action(&mut ctx, &o, &o.admin, tr::instruction::SetRules { new_rules: rules }).unwrap();
    let org: tr::Org = read(&ctx, &o.org);
    assert_eq!(org.spending[3].spent[0], 0);
}
