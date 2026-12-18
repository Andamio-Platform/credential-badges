//! Independent verifier for signed Andamio credentials, built on spruceid/ssi.
//!
//! Checks the Data Integrity `eddsa-rdfc-2022` proof, resolving the issuer's
//! `did:web` live. The signing path in this repo uses a different JSON-LD stack,
//! so agreement between the two is the point of running it.
//!
//! The `ssi` crate is pinned to 0.16 (Cargo.toml). Only the decode and `verify`
//! calls below touch its verification API; a version bump that moves them
//! should change nothing else here.
//!
//! ssi 0.16 API notes:
//!   - VC verification lives behind `DataIntegrity<C, AnySuite>` decoded via
//!     `ssi::claims::data_integrity::from_json_str`, then `.verify(&params)`.
//!   - Credentials are VCDM **v2** (`credentials/v2` context, `validFrom`), so
//!     they decode into `ssi::claims::vc::v2::JsonCredential`. The v1 helper
//!     requires `issuanceDate` and rejects a v2 credential.
//!   - `AnyDidMethod` (in `ssi::dids`, not the prelude) resolves did:web;
//!     `AnySuite` picks `eddsa-rdfc-2022` from the proof's `cryptosuite`.
//!
//! Usage:   ./run.sh <credential.json>
//! Exit:    0 only on a valid proof; non-zero on any finding.

use ssi::claims::data_integrity::{from_json_str, AnySuite, DataIntegrity};
use ssi::claims::vc::v2::JsonCredential;
use ssi::dids::AnyDidMethod;
use ssi::json_ld::ContextLoader;
use ssi::prelude::*;
use std::collections::HashMap;
use std::process::ExitCode;

// eddsa-rdfc-2022 canonicalizes the credential to RDF, which requires expanding
// every `@context`. ssi's bundled StaticLoader carries the W3C contexts but not
// the OB 3.0 or Andamio ones, so they are preloaded: offline and reproducible.
// The Andamio contexts are read from the repo's committed copies, which are the
// bytes credentials.andamio.io serves.
const OB3_CONTEXT_URL: &str = "https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json";
const OB3_CONTEXT_JSON: &str = include_str!("../contexts/ob-v3p0-context-3.0.3.json");
const PROD_CONTEXT_URL: &str = "https://credentials.andamio.io/context/v0.jsonld";
const PROD_CONTEXT_JSON: &str = include_str!("../../../../context/v0.jsonld");
const PROD_V1_CONTEXT_URL: &str = "https://credentials.andamio.io/context/v1.jsonld";
const PROD_V1_CONTEXT_JSON: &str = include_str!("../../../../context/v1.jsonld");

#[tokio::main]
async fn main() -> ExitCode {
    let path = match std::env::args().nth(1) {
        Some(p) => p,
        None => {
            eprintln!("usage: spruce-verify <credential.jsonld>");
            return ExitCode::from(2);
        }
    };

    let json = match std::fs::read_to_string(&path) {
        Ok(j) => j,
        Err(e) => {
            eprintln!("error: cannot read {path}: {e}");
            return ExitCode::from(2);
        }
    };

    // Parse the JSON-LD VCDM 2.0 Verifiable Credential (carries a
    // DataIntegrityProof; `AnySuite` resolves the suite from the proof's
    // `cryptosuite`, here `eddsa-rdfc-2022`).
    let vc: DataIntegrity<JsonCredential, AnySuite> = match from_json_str(&json) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("error: not a parseable DI JSON credential: {e}");
            return ExitCode::from(2);
        }
    };

    // Preload the contexts ssi's StaticLoader does not bundle.
    let mut ctx_map = HashMap::new();
    ctx_map.insert(OB3_CONTEXT_URL.to_string(), OB3_CONTEXT_JSON.to_string());
    ctx_map.insert(PROD_CONTEXT_URL.to_string(), PROD_CONTEXT_JSON.to_string());
    ctx_map.insert(PROD_V1_CONTEXT_URL.to_string(), PROD_V1_CONTEXT_JSON.to_string());
    let loader = match ContextLoader::default().with_context_map_from(ctx_map) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("error: preloaded contexts are not valid JSON-LD: {e}");
            return ExitCode::from(2);
        }
    };

    // did:web resolver: did:web:credentials.andamio.io resolves to
    // https://credentials.andamio.io/.well-known/did.json.
    let params =
        VerificationParameters::from_resolver(AnyDidMethod::default().into_vm_resolver::<AnyMethod>())
            .with_json_ld_loader(loader);

    // --- ssi verification API ----------------------------------------------
    // `verify` returns Ok(Ok(())) on a clean pass, Ok(Err(_)) when the proof
    // is present but invalid, and Err(_) when verification could not run.
    // `warnings=0` is hardcoded below because ssi DI verification is binary
    // (valid / invalid) — it does not surface a distinct warning channel, so
    // the "zero warnings" half of the pass criterion is structurally satisfied.
    match vc.verify(&params).await {
        Ok(Ok(())) => {
            println!("outcome=VALID errors=0 warnings=0");
            ExitCode::SUCCESS
        }
        Ok(Err(invalid)) => {
            println!("outcome=INVALID errors=1 warnings=0");
            println!("finding: {invalid}");
            ExitCode::FAILURE
        }
        Err(e) => {
            println!("outcome=ERROR errors=1 warnings=0");
            println!("verification could not run: {e}");
            ExitCode::FAILURE
        }
    }
    // ---------------------------------------------------------------------
}
