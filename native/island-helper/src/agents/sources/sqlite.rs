//! Strictly read-only SQLite access.
//!
//! SQLite will *create* `-wal`/`-shm` sidecar files next to a WAL-mode database
//! even for a read-only connection when the directory is writable. To leave
//! the agents' folders untouched:
//!
//! * if the sidecars already exist (the owning app has the DB open), we open
//!   with `SQLITE_OPEN_READ_ONLY` and reuse them — nothing new is created and
//!   we see uncheckpointed writes;
//! * otherwise the database is fully checkpointed and nobody is writing, so we
//!   open it with `immutable=1`, which creates no files at all.
//!
//! In both cases `PRAGMA query_only` additionally rejects any write statement.

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// `C:\a b\x.db` -> `file:///C:/a%20b/x.db`
fn file_uri(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut out = String::from("file:");
    if !raw.starts_with('/') {
        out.push_str("///");
    }
    for b in raw.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' | b':' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub fn open_read_only(path: &Path) -> Result<Connection, String> {
    if !path.exists() {
        return Err(format!("{} not found", path.display()));
    }
    let live = sidecar(path, "-wal").exists() || sidecar(path, "-shm").exists();
    let conn = if live {
        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
    } else {
        Connection::open_with_flags(
            format!("{}?mode=ro&immutable=1", file_uri(path)),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
    }
    .map_err(|e| format!("open {}: {e}", path.display()))?;
    conn.busy_timeout(Duration::from_millis(750)).map_err(|e| e.to_string())?;
    conn.pragma_update(None, "query_only", true).map_err(|e| e.to_string())?;
    Ok(conn)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_writes() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("t.db");
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch("create table t(x); insert into t values (1);").unwrap();
        }
        let c = open_read_only(&p).unwrap();
        let n: i64 = c.query_row("select count(*) from t", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        assert!(c.execute("insert into t values (2)", []).is_err());
        assert!(open_read_only(&dir.path().join("missing.db")).is_err());
        assert!(!dir.path().join("missing.db").exists());
    }

    #[test]
    fn checkpointed_wal_db_creates_no_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        // A space in the path exercises the URI encoding.
        let sub = dir.path().join("cc work");
        std::fs::create_dir_all(&sub).unwrap();
        let p = sub.join("w.db");
        {
            let c = Connection::open(&p).unwrap();
            c.pragma_update(None, "journal_mode", "wal").unwrap();
            c.execute_batch("create table t(x); insert into t values (7);").unwrap();
        } // clean close checkpoints and removes -wal/-shm
        assert!(!sidecar(&p, "-wal").exists() && !sidecar(&p, "-shm").exists());
        let c = open_read_only(&p).unwrap();
        let v: i64 = c.query_row("select x from t", [], |r| r.get(0)).unwrap();
        assert_eq!(v, 7);
        drop(c);
        assert!(!sidecar(&p, "-wal").exists(), "-wal was created");
        assert!(!sidecar(&p, "-shm").exists(), "-shm was created");
    }

    #[test]
    fn live_wal_db_sees_uncheckpointed_rows() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("live.db");
        let writer = Connection::open(&p).unwrap();
        writer.pragma_update(None, "journal_mode", "wal").unwrap();
        writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        writer.execute_batch("create table t(x); insert into t values (1), (2);").unwrap();
        let c = open_read_only(&p).unwrap();
        let n: i64 = c.query_row("select count(*) from t", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 2);
    }

    #[test]
    fn uri_encoding() {
        assert_eq!(file_uri(Path::new(r"C:\a b\x#1.db")), "file:///C:/a%20b/x%231.db");
        assert_eq!(file_uri(Path::new("/tmp/x.db")), "file:/tmp/x.db");
    }
}
