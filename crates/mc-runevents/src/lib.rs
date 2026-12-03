//! Read-only port of `readRunEvents` and `streamRunEvents` (src/core/runs/events.ts).
//!
//! One call reads one `data/runs/<runId>/events.ndjson` and returns the accepted lines as one
//! compact JSON array. The lines are passed through as written, never re-serialised, so numbers
//! such as `1e19`, `1.0` or `-0` reach `JSON.parse` in TypeScript with the same text the writer
//! produced. Anything this crate cannot answer exactly returns `Error::Fallback` and TypeScript
//! answers instead.
//!
//! Two modes mirror the two TypeScript readers:
//! - `read`: split on `\n`, trim with the JavaScript `String.prototype.trim` set, keep events
//!   whose `seq` is a number greater than `since`.
//! - `stream`: split like `readline` (`\r\n`, `\n`, lone `\r`), no trim, keep events whose `seq`
//!   is a number. `types` narrows the answer to those event types (usage totals read only
//!   `usage` events, so the payload stays small).
use std::fmt;
use std::fs;
use std::path::Path;

use serde::Deserialize;
use serde::de::{self, IgnoredAny, MapAccess, Visitor};
use serde_json::Value;

/// Files above this size are left to TypeScript. It bounds memory in this call.
pub const MAX_FILE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug)]
pub enum Error {
    /// The request itself is wrong (bad root, bad run id, path leaves the root).
    Request(String),
    /// Not safe to answer here; the caller must use its own implementation.
    Fallback(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Request(message) => write!(f, "request: {message}"),
            Error::Fallback(message) => write!(f, "fallback: {message}"),
        }
    }
}

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Read,
    Stream,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Request {
    pub root: String,
    pub run_id: String,
    pub mode: Mode,
    /// `read` mode only: keep events with `seq` greater than this.
    #[serde(default)]
    pub since: f64,
    /// Keep only events whose `type` is one of these. Empty or absent keeps all.
    #[serde(default)]
    pub types: Vec<String>,
}

/// What a line has to show: a JSON object, with its last `seq` and `type` members.
#[derive(Default)]
struct Probe {
    seq: Option<Value>,
    kind: Option<Value>,
}

enum Field {
    Seq,
    Type,
    Other,
}

impl<'de> Deserialize<'de> for Field {
    fn deserialize<D: de::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl Visitor<'_> for V {
            type Value = Field;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a key")
            }
            // Escaped keys such as "se\u0071" arrive decoded, as JSON.parse reads them.
            fn visit_str<E: de::Error>(self, s: &str) -> Result<Field, E> {
                Ok(match s {
                    "seq" => Field::Seq,
                    "type" => Field::Type,
                    _ => Field::Other,
                })
            }
        }
        d.deserialize_str(V)
    }
}

impl<'de> Deserialize<'de> for Probe {
    fn deserialize<D: de::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Probe;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an object")
            }
            // Only a map is accepted: an array or a scalar line is not an event.
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Probe, A::Error> {
                let mut probe = Probe::default();
                while let Some(field) = map.next_key::<Field>()? {
                    match field {
                        // The last duplicate wins, as in JSON.parse.
                        Field::Seq => probe.seq = Some(map.next_value()?),
                        Field::Type => probe.kind = Some(map.next_value()?),
                        Field::Other => {
                            map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(probe)
            }
        }
        d.deserialize_map(V)
    }
}

/// JavaScript `String.prototype.trim` strips WhiteSpace and LineTerminator. That is not
/// `char::is_whitespace`: it keeps U+FEFF and drops U+0085.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// A line serde rejects but JSON.parse might accept: lone surrogate escapes (`\ud800`), numbers
/// beyond f64 (`1e999`, which JS reads as Infinity) and nesting beyond serde's limit.
fn js_may_accept(line: &str, error: &serde_json::Error) -> bool {
    let text = error.to_string();
    if text.contains("out of range") || text.contains("recursion limit") {
        return true;
    }
    // `\ud800`..`\udfff`: a false positive (an escaped backslash) only costs a fallback.
    let lower = line.to_ascii_lowercase();
    lower.match_indices("\\ud").any(|(at, _)| {
        matches!(
            lower.as_bytes().get(at + 3),
            Some(b'8'..=b'9' | b'a'..=b'f')
        )
    })
}

/// `Ok(Some(true))` keep, `Ok(Some(false))` valid event that is filtered out, `Ok(None)` skip.
fn judge(line: &str, request: &Request) -> Result<Option<bool>, Error> {
    let probe: Probe = match serde_json::from_str(line) {
        Ok(probe) => probe,
        Err(error) if js_may_accept(line, &error) => {
            return Err(Error::Fallback(format!("line needs JSON.parse: {error}")));
        }
        Err(_) => return Ok(None),
    };
    let Some(Value::Number(seq)) = probe.seq else {
        return Ok(None);
    };
    let kept = (request.mode == Mode::Stream || seq.as_f64().is_some_and(|s| s > request.since))
        && (request.types.is_empty()
            || matches!(&probe.kind, Some(Value::String(t)) if request.types.iter().any(|w| w == t)));
    Ok(Some(kept))
}

/// `root/data/runs/<run_id>/events.ndjson`, resolved through symlinks and confined to the real
/// `root/data/runs`. `None` when a part is missing (TypeScript answers an empty list then).
fn events_file(request: &Request) -> Result<Option<std::path::PathBuf>, Error> {
    let root = Path::new(&request.root);
    if !root.is_absolute() {
        return Err(Error::Request("root must be an absolute path".into()));
    }
    let id = &request.run_id;
    if id.is_empty() || id == "." || id == ".." || id.contains(['/', '\\', '\0', ':']) {
        return Err(Error::Request("run id must be one plain path part".into()));
    }
    let runs = match root.join("data/runs").canonicalize() {
        Ok(path) => path,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(Error::Fallback(format!("runs directory unreadable: {e}"))),
    };
    let file = match runs.join(id).join("events.ndjson").canonicalize() {
        Ok(path) => path,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(Error::Fallback(format!("events file unreadable: {e}"))),
    };
    if !file.starts_with(&runs) {
        return Err(Error::Request(
            "events file escapes the runs directory".into(),
        ));
    }
    Ok(Some(file))
}

/// Plain, bounded read of a regular file. A fifo, a directory or an oversized file is a fallback.
fn read_regular(path: &Path) -> Result<String, Error> {
    let regular = |m: fs::Metadata| m.is_file() && m.len() <= MAX_FILE_BYTES;
    // Check before opening: opening a fifo for reading would block this thread.
    if !fs::metadata(path).is_ok_and(regular) {
        return Err(Error::Fallback("not a regular file, or too large".into()));
    }
    let bytes = fs::read(path).map_err(|e| Error::Fallback(format!("read failed: {e}")))?;
    // Same decoding as Node's utf8: invalid bytes become U+FFFD.
    Ok(match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    })
}

pub fn run(request: &Request) -> Result<String, Error> {
    let Some(file) = events_file(request)? else {
        return Ok("[]".into());
    };
    let text = read_regular(&file)?;
    let lines: Box<dyn Iterator<Item = &str>> = match request.mode {
        Mode::Read => Box::new(text.split('\n').map(|l| l.trim_matches(is_js_space))),
        Mode::Stream => Box::new(text.split(['\r', '\n'])),
    };
    let mut out = String::with_capacity(text.len().min(1 << 20) + 2);
    out.push('[');
    let mut first = true;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if judge(line, request)? == Some(true) {
            if !first {
                out.push(',');
            }
            first = false;
            out.push_str(line);
        }
    }
    out.push(']');
    Ok(out)
}

/// One call per read: compact JSON request in, compact JSON array out.
pub fn run_json(request: &str) -> Result<String, Error> {
    let request: Request = serde_json::from_str(request)
        .map_err(|e| Error::Request(format!("invalid request: {e}")))?;
    run(&request)
}

/// `run_json` with every failure, including a panic, turned into a message.
pub fn run_json_caught(request: &str) -> Result<String, String> {
    std::panic::catch_unwind(|| run_json(request).map_err(|e| e.to_string())).unwrap_or_else(
        |panic| {
            let detail = panic
                .downcast_ref::<&str>()
                .map(|s| (*s).to_owned())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown".into());
            Err(format!("panic: {detail}"))
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering::SeqCst};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    struct Root(std::path::PathBuf);
    impl Root {
        fn new(body: &[u8]) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "mc-runevents-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, SeqCst)
            ));
            fs::create_dir_all(dir.join("data/runs/r1")).unwrap();
            fs::write(dir.join("data/runs/r1/events.ndjson"), body).unwrap();
            Root(dir.canonicalize().unwrap())
        }
        fn ask(&self, mode: &str, since: i32) -> Result<String, String> {
            let request = format!(
                r#"{{"root":{:?},"runId":"r1","mode":"{mode}","since":{since}}}"#,
                self.0.to_string_lossy()
            );
            run_json_caught(&request)
        }
    }
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn keeps_raw_number_text_and_skips_bad_lines() {
        let root = Root::new(b"{\"seq\":1,\"n\":1e19}\n\n  \n{bad\n{\"seq\":\"2\"}\n[1]\n{\"seq\":3,\"n\":-0}\n{\"seq\":4");
        assert_eq!(
            root.ask("read", 0).unwrap(),
            r#"[{"seq":1,"n":1e19},{"seq":3,"n":-0}]"#
        );
        assert_eq!(root.ask("read", 1).unwrap(), r#"[{"seq":3,"n":-0}]"#);
    }

    #[test]
    fn modes_split_and_trim_differently() {
        let root = Root::new("\u{feff}{\"seq\":1}\n{\"seq\":2}\r{\"seq\":3}\n".as_bytes());
        // read: BOM is trimmed, a lone \r does not split.
        assert_eq!(root.ask("read", 0).unwrap(), r#"[{"seq":1}]"#);
        // stream: BOM is not trimmed, a lone \r splits.
        assert_eq!(root.ask("stream", 0).unwrap(), r#"[{"seq":2},{"seq":3}]"#);
    }

    #[test]
    fn lines_only_js_can_parse_fall_back() {
        for line in [r#"{"seq":1,"type":"\ud800"}"#, r#"{"seq":1e999}"#] {
            let root = Root::new(line.as_bytes());
            assert!(
                root.ask("read", 0).unwrap_err().contains("fallback"),
                "{line}"
            );
        }
    }

    #[test]
    fn confined_and_regular_only() {
        let root = Root::new(b"");
        let bad = |id: &str| {
            run_json_caught(&format!(
                r#"{{"root":{:?},"runId":{id:?},"mode":"read"}}"#,
                root.0.to_string_lossy()
            ))
        };
        for id in ["..", "a/b", "", "."] {
            assert!(bad(id).unwrap_err().contains("request"), "{id}");
        }
        assert_eq!(bad("missing").unwrap(), "[]");
        fs::create_dir_all(root.0.join("data/runs/d/events.ndjson")).unwrap();
        assert!(bad("d").unwrap_err().contains("fallback"));
    }

    #[cfg(unix)]
    #[test]
    fn symlink_leaving_the_root_is_refused() {
        let root = Root::new(b"");
        let outside = root.0.join("outside.ndjson");
        fs::write(&outside, b"{\"seq\":1}\n").unwrap();
        fs::create_dir_all(root.0.join("data/runs/l")).unwrap();
        // Inside the root but outside data/runs: refused.
        std::os::unix::fs::symlink(&outside, root.0.join("data/runs/l/events.ndjson")).unwrap();
        let request = format!(
            r#"{{"root":{:?},"runId":"l","mode":"read"}}"#,
            root.0.to_string_lossy()
        );
        assert!(run_json_caught(&request).unwrap_err().contains("escapes"));
    }
}
