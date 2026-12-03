//! Read-only port of the page scan in `listOperationalHistory` (src/core/tasks/history.ts).
//!
//! TypeScript keeps the index sync, the stat fingerprint and the file lock. It holds the lock,
//! hands this crate the segment list, and this crate only reads segment files under `root`.
//!
//! Comparison rule: event times and ids are compared as UTF-16 code units, the order of the
//! JavaScript `<` and `>` operators the scan uses. `localeCompare` only orders events when they
//! are written, never when a page is read, so it is not ported. Filters arrive already trimmed and
//! lower-cased by TypeScript; this crate lower-cases each event field with Unicode default rules.
//! Anything it cannot answer exactly returns `Error::Fallback`, and TypeScript answers instead.
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

const SEGMENT_PREFIX: &str = "data/state/history-index/";

#[derive(Debug)]
pub enum Error {
    /// The request itself is wrong (bad path, escape attempt). Not retried.
    Request(String),
    /// The scan is not safe to answer here; the caller must use its own implementation.
    Fallback(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Request(message) => write!(f, "request: {message}"),
            Error::Fallback(message) => write!(f, "fallback: {message}"),
        }
    }
}

#[derive(Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Key {
    pub event_time: String,
    pub id: String,
}

/// An index segment entry. Unknown fields such as `count` are ignored on purpose.
#[derive(Deserialize, Debug)]
pub struct Segment {
    pub file: String,
    pub first: Key,
    pub last: Key,
}

#[derive(Deserialize, Default, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase", default)]
pub struct Filters {
    pub task_id: Option<String>,
    pub project_id: Option<String>,
    pub run_id: Option<String>,
    pub actor: Option<String>,
    pub action: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub terms: Vec<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Request {
    pub root: String,
    pub segments: Vec<Segment>,
    pub cursor: Option<Key>,
    pub page_size: usize,
    pub max_segments: usize,
    #[serde(default)]
    pub filters: Filters,
}

#[derive(Serialize, Debug)]
pub struct Response {
    pub entries: Vec<Value>,
    pub next: Option<NextKey>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NextKey {
    pub event_time: String,
    pub id: String,
}

fn cmp16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// JS `a > cursor.eventTime || (a == && id >= cursor.id)`: the event is at or after the cursor.
fn at_or_after(time: &str, id: &str, cursor: &Key) -> bool {
    match cmp16(time, &cursor.event_time) {
        Ordering::Greater => true,
        Ordering::Equal => cmp16(id, &cursor.id) != Ordering::Less,
        Ordering::Less => false,
    }
}

fn fallback<T>(message: impl Into<String>) -> Result<T, Error> {
    Err(Error::Fallback(message.into()))
}

/// Resolve a segment path under the real root, refusing anything that is not a plain file
/// below `data/state/history-index/`.
fn segment_path(root: &Path, file: &str) -> Result<PathBuf, Error> {
    let tail = file
        .strip_prefix(SEGMENT_PREFIX)
        .ok_or_else(|| Error::Request("Invalid operational history segment path.".into()))?;
    let plain = !tail.is_empty()
        && tail.split('/').all(|part| {
            !part.is_empty() && part != "." && part != ".." && !part.contains(['\\', '\0', ':'])
        });
    if !plain {
        return Err(Error::Request(
            "Invalid operational history segment path.".into(),
        ));
    }
    let resolved = match root.join(file).canonicalize() {
        Ok(path) => path,
        Err(_) => return fallback("segment file unreadable"),
    };
    if !resolved.starts_with(root) {
        return Err(Error::Request("Segment path escapes the root.".into()));
    }
    Ok(resolved)
}

fn read_segment(root: &Path, file: &str) -> Result<Vec<Value>, Error> {
    let path = segment_path(root, file)?;
    // A named pipe or device would block this synchronous read inside the Node process.
    if !fs::metadata(&path).is_ok_and(|meta| meta.is_file()) {
        return fallback("segment is not a regular file");
    }
    let raw = match fs::read(&path) {
        Ok(raw) => raw,
        Err(_) => return fallback("segment file unreadable"),
    };
    let Ok(Value::Object(mut segment)) = serde_json::from_slice::<Value>(&raw) else {
        return fallback("segment is not a JSON object");
    };
    let versioned = segment.get("version").and_then(Value::as_u64) == Some(1);
    match segment.remove("events") {
        Some(Value::Array(events)) if versioned => Ok(events),
        _ => fallback("segment has an unexpected shape"),
    }
}

/// An optional string field. Absent and null read the same way the JS scan treats them.
fn opt_str<'a>(event: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, Error> {
    match event.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => fallback(format!("event field {key} is not a string")),
    }
}

struct Checked<'a> {
    time: &'a str,
    id: &'a str,
    object: &'a Map<String, Value>,
}

fn check(value: &Value) -> Result<Checked<'_>, Error> {
    let Value::Object(object) = value else {
        return fallback("event is not an object");
    };
    let (Some(time), Some(id)) = (opt_str(object, "eventTime")?, opt_str(object, "id")?) else {
        return fallback("event has no eventTime or id");
    };
    Ok(Checked { time, id, object })
}

fn matches(event: &Checked<'_>, filters: &Filters) -> Result<bool, Error> {
    let o = event.object;
    let exact = |key: &str, want: &Option<String>| -> Result<bool, Error> {
        Ok(match want.as_deref() {
            Some(want) if !want.is_empty() => opt_str(o, key)? == Some(want),
            _ => true,
        })
    };
    let contains = |key: &str, want: &Option<String>| -> Result<bool, Error> {
        Ok(match want.as_deref() {
            Some(want) if !want.is_empty() => {
                opt_str(o, key)?.is_some_and(|v| v.to_lowercase().contains(want))
            }
            _ => true,
        })
    };
    if !(exact("taskId", &filters.task_id)?
        && exact("projectId", &filters.project_id)?
        && exact("runId", &filters.run_id)?
        && contains("actor", &filters.actor)?
        && contains("action", &filters.action)?)
    {
        return Ok(false);
    }
    if filters
        .from
        .as_deref()
        .is_some_and(|from| !from.is_empty() && cmp16(event.time, from) == Ordering::Less)
        || filters
            .to
            .as_deref()
            .is_some_and(|to| !to.is_empty() && cmp16(event.time, to) == Ordering::Greater)
    {
        return Ok(false);
    }
    if !filters.terms.is_empty() {
        // JS builds the haystack with a template string: a missing summary reads "undefined".
        let summary = match o.get("summary") {
            None => "undefined",
            Some(Value::String(value)) => value,
            Some(_) => return fallback("summary is not a string"),
        };
        let haystack = format!(
            "{summary} {} {} {} {}",
            opt_str(o, "taskTitle")?.unwrap_or(""),
            opt_str(o, "targetTitle")?.unwrap_or(""),
            opt_str(o, "actor")?.unwrap_or(""),
            opt_str(o, "action")?.unwrap_or(""),
        )
        .to_lowercase();
        if !filters
            .terms
            .iter()
            .all(|term| haystack.contains(term.as_str()))
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn key_of(value: &Value) -> Result<NextKey, Error> {
    let event = check(value)?;
    Ok(NextKey {
        event_time: event.time.to_owned(),
        id: event.id.to_owned(),
    })
}

pub fn run(request: &Request) -> Result<Response, Error> {
    let root = Path::new(&request.root);
    if !root.is_absolute() {
        return Err(Error::Request("root must be an absolute path".into()));
    }
    let root = root
        .canonicalize()
        .map_err(|e| Error::Request(format!("root unreadable: {e}")))?;
    let filters = &request.filters;
    let cursor = request.cursor.as_ref();

    let mut entries: Vec<Value> = Vec::new();
    let mut last_scanned: Option<NextKey> = None;
    let mut visited = 0;
    let mut more_segments = false;
    'segments: for segment in &request.segments {
        if cursor.is_some_and(|c| at_or_after(&segment.last.event_time, &segment.last.id, c)) {
            continue;
        }
        if filters
            .from
            .as_deref()
            .is_some_and(|f| !f.is_empty() && cmp16(&segment.first.event_time, f) == Ordering::Less)
        {
            break;
        }
        if filters.to.as_deref().is_some_and(|t| {
            !t.is_empty() && cmp16(&segment.last.event_time, t) == Ordering::Greater
        }) {
            continue;
        }
        if visited >= request.max_segments {
            more_segments = true;
            break;
        }
        visited += 1;
        for value in read_segment(&root, &segment.file)? {
            let event = check(&value)?;
            last_scanned = Some(NextKey {
                event_time: event.time.to_owned(),
                id: event.id.to_owned(),
            });
            if cursor.is_some_and(|c| at_or_after(event.time, event.id, c))
                || !matches(&event, filters)?
            {
                continue;
            }
            entries.push(value);
            if entries.len() > request.page_size {
                break 'segments;
            }
        }
    }
    let has_more = entries.len() > request.page_size;
    if has_more {
        entries.pop();
    }
    let next = match (has_more, entries.last(), more_segments, last_scanned) {
        (true, Some(last), _, _) => Some(key_of(last)?),
        (_, _, true, Some(scanned)) => Some(scanned),
        _ => None,
    };
    Ok(Response { entries, next })
}

/// One call per page: a compact JSON request in, a compact JSON response out.
pub fn page_json(request: &str) -> Result<String, Error> {
    let request: Request = serde_json::from_str(request)
        .map_err(|e| Error::Request(format!("invalid request: {e}")))?;
    serde_json::to_string(&run(&request)?)
        .map_err(|e| Error::Fallback(format!("response not serializable: {e}")))
}

/// `page_json` with every failure, including a panic, turned into a message. The napi entry
/// point calls this, so a bug here cannot take the Node process down.
pub fn page_json_caught(request: &str) -> Result<String, String> {
    caught(|| page_json(request).map_err(|e| e.to_string()))
}

fn caught(work: impl FnOnce() -> Result<String, String>) -> Result<String, String> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)) {
        Ok(result) => result,
        Err(panic) => {
            let detail = panic
                .downcast_ref::<&str>()
                .map(|s| (*s).to_owned())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown".into());
            Err(format!("panic: {detail}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU32, Ordering::SeqCst};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    struct Root(PathBuf);
    impl Root {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "mc-history-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, SeqCst)
            ));
            fs::create_dir_all(dir.join("data/state/history-index")).unwrap();
            Root(dir.canonicalize().unwrap())
        }
        fn segment(&self, name: &str, events: &[Value]) -> Segment {
            let file = format!("{SEGMENT_PREFIX}{name}.json");
            fs::write(
                self.0.join(&file),
                json!({"version": 1, "events": events}).to_string(),
            )
            .unwrap();
            let key = |e: &Value| Key {
                event_time: e["eventTime"].as_str().unwrap().into(),
                id: e["id"].as_str().unwrap().into(),
            };
            Segment {
                file,
                first: key(&events[0]),
                last: key(events.last().unwrap()),
            }
        }
        fn request(&self, segments: Vec<Segment>) -> Request {
            Request {
                root: self.0.to_string_lossy().into(),
                segments,
                cursor: None,
                page_size: 50,
                max_segments: 16,
                filters: Filters::default(),
            }
        }
    }
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn ev(time: &str, id: &str) -> Value {
        json!({"id": id, "eventTime": time, "actor": "Ada", "action": "run", "outcome": "ok", "summary": "Hello"})
    }

    #[test]
    fn page_json_keeps_key_order_and_numbers() {
        let root = Root::new();
        let file = format!("{SEGMENT_PREFIX}k.json");
        fs::write(
            root.0.join(&file),
            r#"{"version":1,"events":[{"z":1,"id":"a","eventTime":"t1","n":1e21,"s":"\ud83d\ude00","a":0}]}"#,
        )
        .unwrap();
        let key = Key {
            event_time: "t1".into(),
            id: "a".into(),
        };
        let request = serde_json::json!({
            "root": root.0, "pageSize": 5, "maxSegments": 16,
            "segments": [{"file": file, "first": {"eventTime": "t1", "id": "a"}, "last": {"eventTime": key.event_time, "id": key.id}}]
        });
        let out = page_json(&request.to_string()).unwrap();
        // Written order z,id,eventTime,n,s,a survives; the number is a valid JSON number.
        assert!(
            out.starts_with(
                r#"{"entries":[{"z":1,"id":"a","eventTime":"t1","n":1e+21,"s":"😀","a":0}]"#
            ),
            "{out}"
        );
        assert!(matches!(page_json("{"), Err(Error::Request(_))));
    }

    #[test]
    fn a_panic_is_returned_as_an_error() {
        assert_eq!(caught(|| panic!("boom")), Err("panic: boom".into()));
        assert_eq!(caught(|| panic!("{}", 7)), Err("panic: 7".into()));
        assert!(page_json_caught("{").unwrap_err().starts_with("request:"));
    }

    #[test]
    fn refuses_a_segment_that_is_not_a_regular_file() {
        let root = Root::new();
        let key = || Key {
            event_time: "t".into(),
            id: "a".into(),
        };
        let dir = root.0.join(SEGMENT_PREFIX).join("dir.json");
        fs::create_dir(&dir).unwrap();
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut names = vec!["dir.json"];
        #[cfg(unix)]
        {
            let fifo = root.0.join(SEGMENT_PREFIX).join("pipe.json");
            let made = std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .unwrap();
            assert!(made.success());
            names.push("pipe.json");
        }
        for name in names {
            let request = root.request(vec![Segment {
                file: format!("{SEGMENT_PREFIX}{name}"),
                first: key(),
                last: key(),
            }]);
            // Returns at once: a read of the pipe would hang this test.
            match run(&request) {
                Err(Error::Fallback(message)) => {
                    assert!(message.contains("regular file"), "{name}: {message}")
                }
                other => panic!("{name}: {other:?}"),
            }
        }
    }

    #[test]
    fn empty_index_has_no_entries() {
        let root = Root::new();
        let response = run(&root.request(vec![])).unwrap();
        assert!(response.entries.is_empty() && response.next.is_none());
    }

    #[test]
    fn tied_times_page_by_id_with_cursor() {
        let root = Root::new();
        let segment = root.segment("a", &[ev("t2", "c"), ev("t2", "b"), ev("t1", "z")]);
        let mut request = root.request(vec![segment]);
        request.page_size = 1;
        let first = run(&request).unwrap();
        assert_eq!(first.entries[0]["id"], "c");
        assert_eq!(
            first.next,
            Some(NextKey {
                event_time: "t2".into(),
                id: "c".into()
            })
        );
        request.cursor = Some(Key {
            event_time: "t2".into(),
            id: "c".into(),
        });
        assert_eq!(run(&request).unwrap().entries[0]["id"], "b");
    }

    #[test]
    fn segment_cap_yields_a_continuation_key() {
        let root = Root::new();
        let a = root.segment("a", &[ev("t3", "a")]);
        let b = root.segment("b", &[ev("t2", "b")]);
        let mut request = root.request(vec![a, b]);
        request.max_segments = 1;
        let response = run(&request).unwrap();
        assert_eq!(response.entries.len(), 1);
        assert_eq!(
            response.next,
            Some(NextKey {
                event_time: "t3".into(),
                id: "a".into()
            })
        );
    }

    #[test]
    fn utf16_order_differs_from_byte_order() {
        // U+FF5E (BMP) sorts after U+1F600 in UTF-16 units (0xFF5E > 0xD83D), before it in bytes.
        assert_eq!(cmp16("\u{FF5E}", "\u{1F600}"), Ordering::Greater);
        assert_eq!("\u{FF5E}".cmp("\u{1F600}"), Ordering::Less);
    }

    #[test]
    fn search_is_case_folded_and_missing_summary_reads_undefined() {
        let root = Root::new();
        let mut plain = ev("t1", "a");
        plain["summary"] = json!("Größe ÄRGER");
        let mut bare = ev("t0", "b");
        bare.as_object_mut().unwrap().remove("summary");
        let segment = root.segment("a", &[plain, bare]);
        let mut request = root.request(vec![segment]);
        request.filters.terms = vec!["ärger".into()];
        assert_eq!(run(&request).unwrap().entries.len(), 1);
        request.filters.terms = vec!["undefined".into()];
        assert_eq!(run(&request).unwrap().entries[0]["id"], "b");
    }

    #[test]
    fn refuses_paths_outside_the_history_directory() {
        let root = Root::new();
        for file in [
            "data/state/history-events.json",
            "data/state/history-index/../x.json",
            "/etc/passwd",
            "../x",
        ] {
            let mut request = root.request(vec![Segment {
                file: file.into(),
                first: Key {
                    event_time: "t".into(),
                    id: "a".into(),
                },
                last: Key {
                    event_time: "t".into(),
                    id: "a".into(),
                },
            }]);
            request.page_size = 5;
            assert!(matches!(run(&request), Err(Error::Request(_))), "{file}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlink_that_leaves_the_root() {
        let root = Root::new();
        let outside = Root::new();
        let target = outside.segment("o", &[ev("t1", "a")]);
        std::os::unix::fs::symlink(
            outside.0.join(&target.file),
            root.0.join(SEGMENT_PREFIX).join("link.json"),
        )
        .unwrap();
        let request = root.request(vec![Segment {
            file: format!("{SEGMENT_PREFIX}link.json"),
            ..target
        }]);
        assert!(matches!(run(&request), Err(Error::Request(_))));
    }

    #[test]
    fn odd_data_falls_back_instead_of_guessing() {
        let root = Root::new();
        let mut odd = ev("t1", "a");
        odd["actor"] = json!(7);
        let segment = root.segment("a", &[odd]);
        let mut request = root.request(vec![segment]);
        request.filters.terms = vec!["hello".into()];
        assert!(matches!(run(&request), Err(Error::Fallback(_))));
        let missing = Segment {
            file: format!("{SEGMENT_PREFIX}gone.json"),
            first: Key {
                event_time: "t".into(),
                id: "a".into(),
            },
            last: Key {
                event_time: "t".into(),
                id: "a".into(),
            },
        };
        assert!(matches!(
            run(&root.request(vec![missing])),
            Err(Error::Fallback(_))
        ));
    }
}
