use super::*;
use crate::score::{best_score, fuzzy_score, prepare_query};

/// Expected values come from the frozen TypeScript scorer (tests/helpers/palette-fuzzy-reference.ts).
const PARITY: &str = include_str!("../tests/fixtures/palette-parity.json");

fn buffer(items: &[serde_json::Value]) -> Vec<u8> {
    let field =
        |v: &serde_json::Value, k: &str| v[k].as_str().unwrap_or("").replace(['\n', '\r'], " ");
    items
        .iter()
        .map(|i| {
            format!(
                "{}\u{1F}{}\u{1F}{}",
                field(i, "label"),
                field(i, "section"),
                field(i, "meta")
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
        .into_bytes()
}

#[test]
fn scores_match_the_typescript_scorer() {
    let fixture: serde_json::Value = serde_json::from_str(PARITY).unwrap();
    for p in fixture["pairs"].as_array().unwrap() {
        let (q, t) = (p["query"].as_str().unwrap(), p["text"].as_str().unwrap());
        assert_eq!(
            fuzzy_score(q, t),
            p["score"].as_i64().unwrap() as i32,
            "{q:?} vs {t:?}"
        );
    }
}

#[test]
fn searches_match_the_typescript_ranking() {
    let fixture: serde_json::Value = serde_json::from_str(PARITY).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let mut index = Index::default();
        let items = case["items"].as_array().unwrap();
        let count = index.ingest(&buffer(items)).unwrap();
        assert_eq!(count, items.len(), "{}", case["name"]);
        let expected: Vec<SearchHit> = case["hits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| SearchHit {
                id: h["id"].as_u64().unwrap() as u32,
                score: h["score"].as_i64().unwrap() as i32,
            })
            .collect();
        let got = index.search(case["query"].as_str().unwrap(), usize::MAX);
        assert_eq!(got, expected, "{}", case["name"]);
    }
}

#[test]
fn trim_uses_the_ecmascript_whitespace_set() {
    // JS trims U+FEFF and keeps U+0085; Rust's own `trim` does the opposite.
    assert_eq!(prepare_query("\u{FEFF}a\u{FEFF}"), vec![0x61]);
    assert_eq!(prepare_query("\u{85}a"), vec![0x85, 0x61]);
}

#[test]
fn empty_parts_are_skipped_and_nothing_matching_is_minus_one() {
    let q = prepare_query("a");
    assert_eq!(best_score(&q, &["", ""]), -1);
    assert_eq!(best_score(&q, &["zzz", "", "a"]), 1250);
}

#[test]
fn ids_stay_aligned_with_empty_records() {
    let mut index = Index::default();
    assert_eq!(
        index
            .ingest("\u{1F}\u{1F}\nfind me\u{1F}x\u{1F}".as_bytes())
            .unwrap(),
        2
    );
    assert_eq!(
        index.search("find", 10),
        vec![SearchHit { id: 1, score: 1250 }]
    );
}

#[test]
fn ingest_replaces_records_and_empty_buffer_clears() {
    let mut index = Index::default();
    index.ingest(b"a\x1f\x1f").unwrap();
    assert_eq!(index.ingest(b"").unwrap(), 0);
    assert!(index.search("a", 10).is_empty());
}

#[test]
fn invalid_utf8_is_an_error_and_keeps_old_records() {
    let mut index = Index::default();
    index.ingest(b"keep\x1f\x1f").unwrap();
    assert!(index.ingest(&[0xFF, 0xFE]).is_err());
    assert_eq!(index.search("keep", 10).len(), 1);
}

#[test]
fn limit_truncates_after_ordering() {
    let mut index = Index::default();
    index
        .ingest(b"ab\x1f\x1f\nxab\x1f\x1f\nab\x1f\x1f")
        .unwrap();
    let hits = index.search("ab", 2);
    assert_eq!(hits.iter().map(|h| h.id).collect::<Vec<_>>(), vec![0, 2]);
}

#[test]
fn blank_term_has_no_hits() {
    let mut index = Index::default();
    index.ingest(b"a\x1f\x1f").unwrap();
    assert!(index.search("  ", 10).is_empty());
}
