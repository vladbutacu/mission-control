//! Process entry: request JSON on stdin, response JSON on stdout.
//!
//! Exit codes: 0 answered, 2 bad request or path, 4 fallback (the TypeScript path must answer),
//! 5 deadline passed. `panic = "abort"` means no unwinding, so every failure is a `Result`
//! mapped to a code here.
use std::io::{Read, Write};
use std::process::exit;
use std::time::Duration;

use mc_history::{Error, Request, run};

const MAX_REQUEST_BYTES: u64 = 64 * 1024 * 1024;

fn deadline_ms() -> Option<u64> {
    let mut args = std::env::args().skip(1);
    match (args.next().as_deref(), args.next()) {
        (Some("--deadline-ms"), Some(value)) => value.parse().ok(),
        _ => None,
    }
}

fn main() {
    // The deadline also bounds a parent that opened stdin and never closed it.
    if let Some(ms) = deadline_ms() {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(ms));
            exit(5);
        });
    }
    let mut raw = Vec::new();
    if std::io::stdin()
        .take(MAX_REQUEST_BYTES + 1)
        .read_to_end(&mut raw)
        .is_err()
        || raw.len() as u64 > MAX_REQUEST_BYTES
    {
        eprintln!("request unreadable or too large");
        exit(2);
    }
    let request: Request = match serde_json::from_slice(&raw) {
        Ok(request) => request,
        Err(error) => {
            eprintln!("invalid request: {error}");
            exit(2);
        }
    };
    match run(&request).and_then(|response| {
        serde_json::to_vec(&response).map_err(|e| Error::Fallback(e.to_string()))
    }) {
        Ok(bytes) => {
            let mut out = std::io::stdout().lock();
            if out.write_all(&bytes).and_then(|()| out.flush()).is_err() {
                exit(1);
            }
        }
        Err(Error::Request(message)) => {
            eprintln!("{message}");
            exit(2);
        }
        Err(Error::Fallback(message)) => {
            eprintln!("{message}");
            exit(4);
        }
    }
}
