//! Read-only file helpers: recent-file discovery and tail reading.
//!
//! Every function here only opens files for reading.

use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone)]
pub struct FileStamp {
    pub path: PathBuf,
    pub mtime_ms: i64,
    pub len: u64,
}

pub fn system_time_ms(t: SystemTime) -> i64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Recursively lists files under `root` (up to `max_depth` directory levels)
/// whose extension is `ext` and that were modified at or after `since_ms`.
/// Results are sorted newest first and capped at `limit`.
pub fn recent_files(root: &Path, max_depth: usize, ext: &str, since_ms: i64, limit: usize) -> Vec<FileStamp> {
    let mut out = Vec::new();
    walk(root, max_depth, ext, since_ms, &mut out);
    out.sort_by_key(|f| std::cmp::Reverse(f.mtime_ms));
    out.truncate(limit);
    out
}

fn walk(dir: &Path, depth_left: usize, ext: &str, since_ms: i64, out: &mut Vec<FileStamp>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        let path = entry.path();
        if ft.is_dir() {
            if depth_left > 0 {
                walk(&path, depth_left - 1, ext, since_ms, out);
            }
        } else if ft.is_file() && path.extension().and_then(|e| e.to_str()) == Some(ext) {
            if let Ok(meta) = entry.metadata() {
                let mtime_ms = meta.modified().map(system_time_ms).unwrap_or(0);
                if mtime_ms >= since_ms {
                    out.push(FileStamp { path, mtime_ms, len: meta.len() });
                }
            }
        }
    }
}

/// Reads up to `max_bytes` from the end of the file and returns the complete
/// lines inside that window (a leading partial line is dropped).
/// The second value tells whether the window reached the start of the file.
pub fn read_tail_lines(path: &Path, max_bytes: u64) -> io::Result<(Vec<String>, bool)> {
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    let start = len.saturating_sub(max_bytes);
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::with_capacity((len - start) as usize);
    f.take(max_bytes).read_to_end(&mut buf)?;
    let mut text = String::from_utf8_lossy(&buf).into_owned();
    if start > 0 {
        match text.find('\n') {
            Some(i) => {
                text.drain(..=i);
            }
            None => text.clear(),
        }
    }
    let lines = text.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_owned).collect();
    Ok((lines, start == 0))
}

/// Reads the first line of a file, giving up after `max_bytes`.
pub fn read_first_line(path: &Path, max_bytes: u64) -> io::Result<Option<String>> {
    let f = File::open(path)?;
    let mut reader = BufReader::new(f.take(max_bytes));
    let mut line = String::new();
    let n = reader.read_line(&mut line)?;
    if n == 0 || !line.ends_with('\n') && n as u64 >= max_bytes {
        return Ok(None);
    }
    Ok(Some(line.trim().to_owned()))
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE").map(PathBuf::from).or_else(std::env::home_dir).unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn tail_drops_partial_first_line() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.jsonl");
        let mut f = File::create(&p).unwrap();
        writeln!(f, "first-long-line-xxxxxxxx").unwrap();
        writeln!(f, "second").unwrap();
        writeln!(f, "third").unwrap();
        drop(f);
        let (lines, whole) = read_tail_lines(&p, 16).unwrap();
        assert_eq!(lines, vec!["second", "third"]);
        assert!(!whole);
        let (lines, whole) = read_tail_lines(&p, 4096).unwrap();
        assert_eq!(lines.len(), 3);
        assert!(whole);
    }

    #[test]
    fn recent_files_respects_depth_and_ext() {
        let dir = tempfile::tempdir().unwrap();
        let deep = dir.path().join("a").join("b");
        fs::create_dir_all(&deep).unwrap();
        File::create(dir.path().join("a").join("x.jsonl")).unwrap();
        File::create(deep.join("y.jsonl")).unwrap();
        File::create(deep.join("z.txt")).unwrap();
        assert_eq!(recent_files(dir.path(), 1, "jsonl", 0, 10).len(), 1);
        assert_eq!(recent_files(dir.path(), 2, "jsonl", 0, 10).len(), 2);
        assert_eq!(recent_files(dir.path(), 2, "jsonl", i64::MAX, 10).len(), 0);
    }

    #[test]
    fn first_line() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.jsonl");
        fs::write(&p, "{\"a\":1}\n{\"b\":2}\n").unwrap();
        assert_eq!(read_first_line(&p, 1024).unwrap().as_deref(), Some("{\"a\":1}"));
        assert_eq!(read_first_line(&p, 3).unwrap(), None);
    }
}
