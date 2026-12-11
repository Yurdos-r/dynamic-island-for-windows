//! Minimal property-testing helpers (test builds only, no extra dependencies).
//!
//! A case generator gets a seeded [`Rng`]; [`check`] runs it for many seeds
//! and, on failure, reports the seed so the case can be replayed with
//! `PROP_SEED=<seed> cargo test <name>`. `PROP_CASES` raises the case count.

use std::panic::{catch_unwind, AssertUnwindSafe};

/// SplitMix64: tiny, fast, and good enough for test-case generation.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed ^ 0x9E37_79B9_7F4A_7C15)
    }
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    /// Uniform in `lo..=hi`.
    pub fn range(&mut self, lo: i64, hi: i64) -> i64 {
        assert!(lo <= hi);
        let span = (hi as i128 - lo as i128 + 1) as u128;
        (lo as i128 + (self.next_u64() as u128 % span) as i128) as i64
    }
    pub fn below(&mut self, n: usize) -> usize {
        self.range(0, n as i64 - 1) as usize
    }
    pub fn bool(&mut self) -> bool {
        self.next_u64() & 1 == 1
    }
    pub fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[self.below(xs.len())]
    }

    /// Characters that have broken text handling before: ASCII, CJK, emoji
    /// (astral, ZWJ sequences), combining marks, every flavour of Unicode
    /// whitespace, C0/C1 controls, BOM, and a few lone extremes.
    pub fn nasty_char(&mut self) -> char {
        const POOL: &[char] = &[
            'a',
            'Z',
            '0',
            ' ',
            '_',
            '-',
            '/',
            '\\',
            '"',
            '\'',
            '.',
            '…',
            '你',
            '搬',
            '砖',
            '✨',
            '🔥',
            '🧑',
            '\u{200D}',
            '💻',
            '\u{0301}',
            '\t',
            '\n',
            '\r',
            '\u{000B}',
            '\u{000C}',
            '\u{0085}',
            '\u{00A0}',
            '\u{1680}',
            '\u{2000}',
            '\u{2007}',
            '\u{200A}',
            '\u{2028}',
            '\u{2029}',
            '\u{202F}',
            '\u{205F}',
            '\u{3000}',
            '\u{FEFF}',
            '\u{180E}',
            '\u{200B}',
            '\u{0000}',
            '\u{0007}',
            '\u{001F}',
            '\u{007F}',
            '\u{009F}',
            '\u{FFFD}',
            '\u{10FFFF}',
            'ω',
            '･',
        ];
        if self.below(8) == 0 {
            // Anything at all from the BMP or beyond (skipping surrogates).
            loop {
                if let Some(c) = char::from_u32(self.range(0, 0x10FFFF) as u32) {
                    return c;
                }
            }
        }
        *self.pick(POOL)
    }
    pub fn nasty_string(&mut self, max_len: usize) -> String {
        let n = self.below(max_len + 1);
        (0..n).map(|_| self.nasty_char()).collect()
    }
    pub fn ascii_ident(&mut self, max_len: usize) -> String {
        const A: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789_";
        let n = 1 + self.below(max_len);
        (0..n).map(|_| *self.pick(A) as char).collect()
    }
}

/// Number of cases per property (`PROP_CASES`, default `default`).
pub fn cases(default: u64) -> u64 {
    std::env::var("PROP_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

/// Runs `prop` for `n` seeds (or just `PROP_SEED`); panics with the failing seed.
pub fn check(name: &str, n: u64, mut prop: impl FnMut(&mut Rng)) {
    let seeds: Vec<u64> = match std::env::var("PROP_SEED").ok().and_then(|v| v.parse().ok()) {
        Some(s) => vec![s],
        None => (0..cases(n)).collect(),
    };
    for seed in seeds {
        let r = catch_unwind(AssertUnwindSafe(|| prop(&mut Rng::new(seed))));
        if let Err(e) = r {
            let msg = e
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string()))
                .unwrap_or_default();
            panic!("property {name} failed for PROP_SEED={seed}: {msg}");
        }
    }
}
