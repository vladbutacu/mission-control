//! Palette scoring. A line-for-line port of the TypeScript `fuzzyScore` / `bestFuzzyScore`
//! that `src/ui/overlays/palette-fuzzy.ts` held before the engine replaced it.
//!
//! Parity depends on three JavaScript details that Rust does not share by default:
//! strings are indexed in UTF-16 code units, `trim()` uses the ECMAScript whitespace set,
//! and `toLowerCase()` runs before `trim()`. All three are reproduced here.

/// ECMAScript `WhiteSpace` and `LineTerminator`. It differs from `char::is_whitespace`:
/// U+FEFF is trimmed and U+0085 is not.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `text.toLowerCase()` as UTF-16 code units, the unit JavaScript indexes by.
fn lower_utf16(text: &str) -> Vec<u16> {
    text.to_lowercase().encode_utf16().collect()
}

/// `query.toLowerCase().trim()` as UTF-16 code units.
pub fn prepare_query(query: &str) -> Vec<u16> {
    let lower = query.to_lowercase();
    lower.trim_matches(is_js_space).encode_utf16().collect()
}

fn find(haystack: &[u16], needle: &[u16]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Score of an already prepared query against one text. `-1` means no match.
fn score_prepared(q: &[u16], text: &str) -> i32 {
    if q.is_empty() {
        return 0;
    }
    let t = lower_utf16(text);
    if t.is_empty() {
        return -1;
    }

    if let Some(index) = find(&t, q) {
        let index = index as i32;
        let prefix = if t.starts_with(q) { 50 } else { 0 };
        return 1000 + (200 - index) + prefix;
    }

    let (mut qi, mut score, mut last): (usize, i32, Option<usize>) = (0, 0, None);
    for (ti, &unit) in t.iter().enumerate() {
        if qi >= q.len() {
            break;
        }
        if unit != q[qi] {
            continue;
        }
        let gap = last.map_or(ti, |l| ti - l - 1) as i32;
        score += 12 - gap.min(11);
        let boundary = ti == 0 || matches!(t[ti - 1], 0x20 | 0x2F | 0x2D); // ' ' '/' '-'
        if boundary {
            score += 6;
        }
        last = Some(ti);
        qi += 1;
    }
    if qi == q.len() { score } else { -1 }
}

/// `fuzzyScore(query, text)`. Tests only: the engine always prepares the query once.
#[cfg(test)]
pub fn fuzzy_score(query: &str, text: &str) -> i32 {
    score_prepared(&prepare_query(query), text)
}

/// `bestFuzzyScore(query, parts)`: the best part wins and empty parts are skipped.
pub fn best_score(query: &[u16], parts: &[&str]) -> i32 {
    parts
        .iter()
        .filter(|p| !p.is_empty())
        .map(|p| score_prepared(query, p))
        .fold(-1, i32::max)
}
