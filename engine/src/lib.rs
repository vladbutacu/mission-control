//! Shared Rust core. Compiled to Wasm for the browser and linked as a library by the server.
//!
//! First function: command palette search. The UI sends the palette items once (`ingestBuffer`)
//! and then sends one query per keystroke (`searchBatch`). Hits come back as item ids, which
//! are the items' positions in the ingested buffer.

mod score;

use serde::{Deserialize, Serialize};
use tsify::{Ts, Tsify};
use wasm_bindgen::prelude::*;

/// Between the fields of one record: label, section, meta.
const FIELD_SEP: char = '\u{1F}';

#[derive(Debug, Clone, PartialEq, Tsify, Serialize, Deserialize)]
pub struct SearchQuery {
    pub term: String,
    pub limit: usize,
}

/// `id` is the record's position in the buffer. `score` is the integer palette score.
#[derive(Debug, Clone, PartialEq, Eq, Tsify, Serialize, Deserialize)]
pub struct SearchHit {
    pub id: u32,
    pub score: i32,
}

/// The searchable records and the search over them. No JavaScript types, so native tests
/// can run it. `Engine` is the thin wasm-bindgen shell around it.
#[derive(Default)]
struct Index {
    /// label, section, meta per record. Position is the id.
    records: Vec<[String; 3]>,
}

impl Index {
    /// Replace the records from `\n`-delimited UTF-8 lines of `label US section US meta`.
    /// Empty lines are kept: ids must stay aligned with the caller's item array.
    fn ingest(&mut self, raw: &[u8]) -> Result<usize, std::str::Utf8Error> {
        let text = std::str::from_utf8(raw)?;
        self.records = if text.is_empty() {
            Vec::new()
        } else {
            text.split('\n')
                .map(|line| {
                    let mut f = line.splitn(3, FIELD_SEP);
                    let mut next = || f.next().unwrap_or_default().to_string();
                    [next(), next(), next()]
                })
                .collect()
        };
        Ok(self.records.len())
    }

    /// Hits ordered by score, best first, then by id. A blank term has no hits.
    /// Ties between equal scores are re-ordered by the caller (`localeCompare` needs ICU).
    fn search(&self, term: &str, limit: usize) -> Vec<SearchHit> {
        let q = score::prepare_query(term);
        if q.is_empty() {
            return Vec::new();
        }
        let mut hits: Vec<SearchHit> = self
            .records
            .iter()
            .enumerate()
            .filter_map(|(id, r)| {
                let score = score::best_score(&q, &[&r[0], &r[1], &r[2]]);
                (score >= 0).then_some(SearchHit {
                    id: id as u32,
                    score,
                })
            })
            .collect();
        hits.sort_unstable_by(|a, b| b.score.cmp(&a.score).then(a.id.cmp(&b.id)));
        hits.truncate(limit);
        hits
    }
}

#[wasm_bindgen]
pub struct Engine {
    index: Index,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl Engine {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            index: Index::default(),
        }
    }

    /// Load the records from a UTF-8 buffer. A `Transferable` buffer skips the `postMessage`
    /// clone, but wasm-bindgen still copies the bytes into Wasm memory for the `&[u8]` argument.
    #[wasm_bindgen(js_name = ingestBuffer)]
    pub fn ingest_buffer(&mut self, raw_bytes: &[u8]) -> Result<usize, JsError> {
        self.index
            .ingest(raw_bytes)
            .map_err(|e| JsError::new(&format!("Invalid UTF-8 buffer: {e}")))
    }

    /// One call per query. Returns `Vec<Ts<SearchHit>>` because tsify does not support `Ts<Vec<T>>`.
    #[wasm_bindgen(js_name = searchBatch)]
    pub fn search_batch(&self, query: Ts<SearchQuery>) -> Result<Vec<Ts<SearchHit>>, JsError> {
        let q: SearchQuery = query.to_rust()?;
        self.index
            .search(&q.term, q.limit)
            .iter()
            .map(|hit| hit.into_ts().map_err(JsError::from))
            .collect()
    }
}

#[cfg(test)]
mod tests;
