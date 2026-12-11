//! Lenient timestamp parsing for the different formats the agents write.

use chrono::{DateTime, NaiveDateTime, Utc};

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// Parses the timestamp formats seen in the wild into unix milliseconds:
///
/// * RFC 3339 / ISO 8601 (`2026-12-07T10:23:13.712Z`, `...+08:00`)
/// * Go/SQLite style with a space and 7-digit fractions
///   (`2026-12-07 06:42:23.6752771+00:00`)
/// * Naive datetimes without an offset (assumed UTC)
/// * Unix seconds or milliseconds as a string
pub fn parse_ts(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(n) = s.parse::<i64>() {
        return Some(normalize_epoch(n));
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.timestamp_millis());
    }
    // `2026-12-07 06:42:23.6752771+00:00` -> replace the first space with `T`.
    let t = s.replacen(' ', "T", 1);
    if let Ok(dt) = DateTime::parse_from_rfc3339(&t) {
        return Some(dt.timestamp_millis());
    }
    // Trailing ` UTC` / `Z`-less naive datetimes.
    let naive = t.trim_end_matches(" UTC").trim_end_matches('Z');
    for fmt in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S"] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(naive, fmt) {
            return Some(ndt.and_utc().timestamp_millis());
        }
    }
    None
}

/// Seconds vs milliseconds heuristic for unix epochs.
pub fn normalize_epoch(n: i64) -> i64 {
    if n.unsigned_abs() < 100_000_000_000 {
        n * 1000
    } else {
        n
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_iso_z() {
        assert_eq!(parse_ts("1970-01-01T00:00:01.500Z"), Some(1500));
    }

    #[test]
    fn parses_go_style_seven_digit_fraction() {
        let a = parse_ts("2026-12-07 06:42:23.6752771+00:00").unwrap();
        let b = parse_ts("2026-12-07T06:42:23.675Z").unwrap();
        assert_eq!(a, b);
    }

    #[test]
    fn parses_offsets_and_naive() {
        let a = parse_ts("2026-12-07T14:00:00+08:00").unwrap();
        let b = parse_ts("2026-12-07 06:00:00").unwrap();
        assert_eq!(a, b);
    }

    #[test]
    fn parses_epochs() {
        assert_eq!(parse_ts("1794206725"), Some(1_794_206_725_000));
        assert_eq!(parse_ts("1796635509084"), Some(1_796_635_509_084));
        assert_eq!(parse_ts("garbage"), None);
        assert_eq!(parse_ts(""), None);
    }
}
