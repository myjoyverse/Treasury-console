//! Sets the program's address at build time, so every copy of the console
//! deploys its own program without editing source files.
//!
//! The address comes from, in order: the `TREASURY_PROGRAM_ID` environment
//! variable; the public half of `target/deploy/treasury_rules-keypair.json`
//! (the setup script creates it); or a fixed placeholder for tests.

use std::{env, fs, path::PathBuf};

const PLACEHOLDER: &str = "US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx";

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let keypair = manifest.join("../../target/deploy/treasury_rules-keypair.json");
    println!("cargo:rerun-if-env-changed=TREASURY_PROGRAM_ID");
    println!("cargo:rerun-if-changed={}", keypair.display());

    let id = env::var("TREASURY_PROGRAM_ID").ok().or_else(|| {
        let text = fs::read_to_string(&keypair).ok()?;
        let bytes: Vec<u8> = text
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .split(',')
            .map(|b| b.trim().parse::<u8>())
            .collect::<Result<_, _>>()
            .ok()?;
        (bytes.len() == 64).then(|| bs58::encode(&bytes[32..]).into_string())
    });
    let id = id.unwrap_or_else(|| PLACEHOLDER.to_string());
    let out = PathBuf::from(env::var("OUT_DIR").unwrap()).join("program_id.rs");
    fs::write(out, format!("declare_id!(\"{id}\");\n")).unwrap();
}
