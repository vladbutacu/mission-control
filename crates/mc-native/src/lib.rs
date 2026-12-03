//! Mission Control native module, loaded in-process through napi-rs (feature `napi8`, Node 20+).
//!
//! Rules for every export: read-only, no global state, no environment reads, and no panic
//! may reach Node. A panic or a scan error comes back as a JS `Error`; the TypeScript loader
//! then answers with its own implementation.
use napi::{Error, Result};
use napi_derive::napi;

/// Bumped when an export changes shape. The TypeScript loader refuses any other value.
const API_VERSION: u32 = 2;

#[napi]
pub fn api_version() -> u32 {
    API_VERSION
}

/// `<os>-<arch>` this binary was built for, as Rust names them.
#[napi]
pub fn target() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

/// One history page. `request` and the result are compact JSON text (see `mc_history::Request`).
/// Panics are caught inside `page_json_caught` and come back as an `Error`.
#[napi]
pub fn history_page(request: String) -> Result<String> {
    mc_history::page_json_caught(&request).map_err(Error::from_reason)
}

/// One run-events read. `request` and the result are compact JSON text (see `mc_runevents::Request`).
/// Panics are caught inside `run_json_caught` and come back as an `Error`.
#[napi]
pub fn run_events(request: String) -> Result<String> {
    mc_runevents::run_json_caught(&request).map_err(Error::from_reason)
}
