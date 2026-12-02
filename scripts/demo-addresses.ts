/**
 * Print a fresh, random address on each test network, to use as a pretend
 * supplier in the walkthrough. The keys are thrown away: test coins sent to
 * these addresses are gone for good, which is fine for test coins.
 *
 *   npm run demo-addresses
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bitcoin as btc, ethereum as eth } from '@treasury/core';
import { Keypair } from '@solana/web3.js';

const k1 = secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true);
console.log(`Solana    ${Keypair.generate().publicKey.toBase58()}`);
console.log(`Ethereum  ${eth.ethereumAddress(k1)}`);
console.log(`Bitcoin   ${btc.bitcoinAddress(k1)}`);
