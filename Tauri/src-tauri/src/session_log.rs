use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub const MAX_ENTRIES: usize = 1000;
pub const MAX_MESSAGE_CHARS: usize = 512;
pub const MAX_SCOPE_CHARS: usize = 64;
pub const MAX_FILE_BYTES: usize = 512 * 1024; // 512 KB

const LEVEL_DEBUG: u8 = 0;
const LEVEL_INFO: u8 = 1;
const LEVEL_WARN: u8 = 2;
const LEVEL_ERROR: u8 = 3;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogEntry {
    pub ts_ms: u64,
    pub level: String,
    pub scope: String,
    pub message: String,
}

struct LogFileState {
    path: PathBuf,
    written_bytes: usize,
}

static LOG_BUFFER: OnceLock<Mutex<VecDeque<SessionLogEntry>>> = OnceLock::new();
static LOG_FILE: OnceLock<Mutex<Option<LogFileState>>> = OnceLock::new();
static MIN_LEVEL: AtomicU8 = AtomicU8::new(LEVEL_INFO);

fn buffer() -> &'static Mutex<VecDeque<SessionLogEntry>> {
    LOG_BUFFER.get_or_init(|| Mutex::new(VecDeque::with_capacity(MAX_ENTRIES)))
}

fn log_file() -> &'static Mutex<Option<LogFileState>> {
    LOG_FILE.get_or_init(|| Mutex::new(None))
}

fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_level(level: &str) -> &'static str {
    match level.trim().to_ascii_lowercase().as_str() {
        "error" | "err" | "e" => "error",
        "warn" | "warning" | "w" => "warn",
        "debug" | "d" => "debug",
        _ => "info",
    }
}

fn level_rank(level: &str) -> u8 {
    match normalize_level(level) {
        "debug" => LEVEL_DEBUG,
        "warn" => LEVEL_WARN,
        "error" => LEVEL_ERROR,
        _ => LEVEL_INFO,
    }
}

fn rank_to_level(rank: u8) -> &'static str {
    match rank {
        LEVEL_DEBUG => "debug",
        LEVEL_WARN => "warn",
        LEVEL_ERROR => "error",
        _ => "info",
    }
}

pub fn set_min_level(level: &str) -> String {
    let norm = normalize_level(level);
    MIN_LEVEL.store(level_rank(norm), Ordering::SeqCst);
    norm.to_string()
}

pub fn get_min_level() -> String {
    rank_to_level(MIN_LEVEL.load(Ordering::SeqCst)).to_string()
}

fn format_entry_line(entry: &SessionLogEntry) -> String {
    format!(
        "[{}] [{}] [{}] {}\n",
        entry.ts_ms,
        entry.level.to_ascii_uppercase(),
        entry.scope,
        entry.message
    )
}

fn truncate_log_file(state: &mut LogFileState) {
    if let Ok(_f) = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&state.path)
    {
        state.written_bytes = 0;
    }
}

fn compact_log_file(state: &mut LogFileState, entries: &VecDeque<SessionLogEntry>) {
    let mut kept_lines: Vec<String> = Vec::new();
    let mut total_bytes = 0usize;

    for entry in entries.iter().rev() {
        let line = format_entry_line(entry);
        let len = line.len();
        if total_bytes + len > MAX_FILE_BYTES {
            break;
        }
        total_bytes += len;
        kept_lines.push(line);
    }
    kept_lines.reverse();

    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&state.path)
    {
        let mut written = 0usize;
        let mut ok = true;
        for line in &kept_lines {
            if f.write_all(line.as_bytes()).is_ok() {
                written += line.len();
            } else {
                ok = false;
                break;
            }
        }
        let _ = f.flush();
        if ok {
            state.written_bytes = written;
        }
    }
}

pub fn init_log_file(path: PathBuf) {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            let _ = fs::create_dir_all(parent);
        }
    }

    let _ = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&path);

    if let Ok(mut file_guard) = log_file().lock() {
        *file_guard = Some(LogFileState {
            path,
            written_bytes: 0,
        });
    }
}

pub fn get_log_file_path() -> Option<String> {
    log_file()
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|s| s.path.to_string_lossy().to_string()))
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    let mut chars = input.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        let keep = max_chars.saturating_sub(3);
        let prefix: String = collected.chars().take(keep).collect();
        format!("{}...", prefix)
    } else {
        collected
    }
}

fn redact_sensitive_params(input: &str) -> String {
    const KEYS: &[&str] = &["token=", "salt=", "t=", "s=", "p="];
    let mut out = input.to_string();
    for key in KEYS {
        let mut search_from = 0usize;
        while let Some(rel_idx) = out[search_from..].find(key) {
            let abs_idx = search_from + rel_idx;
            // Only redact when preceded by a query/delimiter boundary (avoid corrupting words like "content=")
            let valid_boundary = if abs_idx == 0 {
                true
            } else {
                matches!(
                    out.as_bytes()[abs_idx - 1],
                    b'?' | b'&' | b' ' | b';' | b',' | b'(' | b'[' | b'"' | b'\''
                )
            };
            if !valid_boundary {
                search_from = abs_idx + key.len();
                continue;
            }
            let val_start = abs_idx + key.len();
            let val_end = out[val_start..]
                .find(|c: char| matches!(c, '&' | ' ' | ';' | ',' | ')' | ']' | '"' | '\'' | '\n'))
                .map(|i| val_start + i)
                .unwrap_or(out.len());
            if val_end > val_start && &out[val_start..val_end] != "[REDACTED]" {
                out.replace_range(val_start..val_end, "[REDACTED]");
                search_from = val_start + "[REDACTED]".len();
            } else {
                search_from = val_end;
            }
        }
    }
    out
}

fn sanitize_message(message: String) -> String {
    let redacted = redact_sensitive_params(&message);
    truncate_chars(&redacted, MAX_MESSAGE_CHARS)
}

pub fn record(level: &str, scope: &str, message: impl Into<String>) {
    let norm_level = normalize_level(level);
    if level_rank(norm_level) < MIN_LEVEL.load(Ordering::Relaxed) {
        return;
    }
    let clean_scope = truncate_chars(scope.trim(), MAX_SCOPE_CHARS);
    let clean_msg = sanitize_message(message.into());

    let entry = SessionLogEntry {
        ts_ms: current_epoch_ms(),
        level: norm_level.to_string(),
        scope: clean_scope,
        message: clean_msg,
    };

    let line = format_entry_line(&entry);

    if let Ok(mut guard) = buffer().lock() {
        if guard.len() >= MAX_ENTRIES {
            let overflow = guard.len() + 1 - MAX_ENTRIES;
            for _ in 0..overflow {
                guard.pop_front();
            }
        }
        guard.push_back(entry);

        if let Ok(mut file_guard) = log_file().lock() {
            if let Some(ref mut state) = *file_guard {
                if state.written_bytes + line.len() > MAX_FILE_BYTES {
                    compact_log_file(state, &guard);
                } else if let Ok(mut f) = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&state.path)
                {
                    if f.write_all(line.as_bytes()).is_ok() {
                        state.written_bytes += line.len();
                    }
                }
            }
        }
    }
}

pub fn debug(scope: &str, message: impl Into<String>) {
    record("debug", scope, message);
}

pub fn info(scope: &str, message: impl Into<String>) {
    record("info", scope, message);
}

pub fn warn(scope: &str, message: impl Into<String>) {
    record("warn", scope, message);
}

pub fn error(scope: &str, message: impl Into<String>) {
    record("error", scope, message);
}

pub fn get_entries() -> Vec<SessionLogEntry> {
    get_entries_filtered(None)
}

pub fn get_entries_filtered(min_level: Option<&str>) -> Vec<SessionLogEntry> {
    let min_rank = min_level
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(level_rank)
        .unwrap_or(LEVEL_DEBUG);
    buffer()
        .lock()
        .map(|guard| {
            guard
                .iter()
                .filter(|e| level_rank(&e.level) >= min_rank)
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

pub fn clear() {
    if let Ok(mut guard) = buffer().lock() {
        guard.clear();
        if let Ok(mut file_guard) = log_file().lock() {
            if let Some(ref mut state) = *file_guard {
                truncate_log_file(state);
            }
        }
    }
}

#[tauri::command]
pub fn app_get_session_logs(min_level: Option<String>) -> Vec<SessionLogEntry> {
    get_entries_filtered(min_level.as_deref())
}

#[tauri::command]
pub fn app_clear_session_logs() {
    clear();
}

#[tauri::command]
pub fn app_append_session_log(level: String, scope: String, message: String) {
    record(&level, &scope, message);
}

#[tauri::command]
pub fn app_set_session_log_level(level: String) -> String {
    set_min_level(&level)
}

#[tauri::command]
pub fn app_get_session_log_level() -> String {
    get_min_level()
}

#[tauri::command]
pub fn app_get_session_log_file_path() -> Option<String> {
    get_log_file_path()
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_holad_app_MediaSessionPlugin_nativeLog(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    level: jni::objects::JString,
    scope: jni::objects::JString,
    message: jni::objects::JString,
) {
    let level_str: String = env
        .get_string(&level)
        .map(|s| s.into())
        .unwrap_or_else(|_| "info".to_string());
    let scope_str: String = env
        .get_string(&scope)
        .map(|s| s.into())
        .unwrap_or_else(|_| "Android".to_string());
    let msg_str: String = env
        .get_string(&message)
        .map(|s| s.into())
        .unwrap_or_default();

    if !msg_str.is_empty() {
        record(&level_str, &scope_str, msg_str);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_lock() -> std::sync::MutexGuard<'static, ()> {
        static TEST_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();
        TEST_MUTEX
            .get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn test_ring_buffer_cap_and_fifo_eviction() {
        let _guard = test_lock();
        set_min_level("info");
        clear();

        for i in 0..(MAX_ENTRIES + 20) {
            info("test", format!("msg-{i}"));
        }

        let entries = get_entries();
        assert_eq!(entries.len(), MAX_ENTRIES);
        assert_eq!(entries.first().unwrap().message, "msg-20");
        assert_eq!(
            entries.last().unwrap().message,
            format!("msg-{}", MAX_ENTRIES + 19)
        );
        clear();
    }

    #[test]
    fn test_clear_empties_buffer() {
        let _guard = test_lock();
        set_min_level("info");
        clear();
        info("a", "one");
        warn("b", "two");
        error("c", "three");
        assert_eq!(get_entries().len(), 3);

        clear();
        assert!(get_entries().is_empty());
    }

    #[test]
    fn test_message_truncation_and_redaction() {
        let _guard = test_lock();
        set_min_level("info");
        clear();

        let long_msg = "x".repeat(MAX_MESSAGE_CHARS + 100);
        info("trunc", long_msg);
        let entries = get_entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].message.chars().count(), MAX_MESSAGE_CHARS);
        assert!(entries[0].message.ends_with("..."));

        clear();
        info(
            "auth",
            "GET /rest/stream?id=42&t=supersecret&s=mysalt&u=alice&token=abc123 content=ok",
        );
        let entries = get_entries();
        assert_eq!(entries.len(), 1);
        assert!(!entries[0].message.contains("supersecret"));
        assert!(!entries[0].message.contains("mysalt"));
        assert!(!entries[0].message.contains("abc123"));
        assert!(entries[0].message.contains("t=[REDACTED]"));
        assert!(entries[0].message.contains("s=[REDACTED]"));
        assert!(entries[0].message.contains("token=[REDACTED]"));
        assert!(entries[0].message.contains("content=ok"));
        clear();
    }

    #[test]
    fn test_level_normalization() {
        let _guard = test_lock();
        set_min_level("debug");
        clear();
        record("DEBUG", "s", "d1");
        record("WARNING", "s", "w1");
        record("ERR", "s", "e1");
        record("unknown", "s", "i1");
        let entries = get_entries();
        assert_eq!(entries[0].level, "debug");
        assert_eq!(entries[1].level, "warn");
        assert_eq!(entries[2].level, "error");
        assert_eq!(entries[3].level, "info");
        clear();
        set_min_level("info");
    }

    #[test]
    fn test_set_min_level_and_filtering() {
        let _guard = test_lock();
        clear();

        assert_eq!(set_min_level("WARNING"), "warn");
        assert_eq!(get_min_level(), "warn");
        debug("s", "skip-debug");
        info("s", "skip-info");
        warn("s", "keep-warn");
        error("s", "keep-error");
        let entries = get_entries();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].message, "keep-warn");
        assert_eq!(entries[1].message, "keep-error");

        clear();
        assert_eq!(set_min_level("debug"), "debug");
        assert_eq!(get_min_level(), "debug");
        debug("s", "d");
        info("s", "i");
        warn("s", "w");
        error("s", "e");

        assert_eq!(get_entries_filtered(Some("debug")).len(), 4);
        assert_eq!(get_entries_filtered(Some("info")).len(), 3);
        assert_eq!(get_entries_filtered(Some("warn")).len(), 2);
        assert_eq!(get_entries_filtered(Some("error")).len(), 1);
        assert_eq!(get_entries_filtered(None).len(), 4);

        clear();
        set_min_level("info");
    }

    fn unique_temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "holad_session_log_test_{}_{}_{}",
            name,
            std::process::id(),
            current_epoch_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn reset_log_file_state() {
        if let Ok(mut guard) = log_file().lock() {
            *guard = None;
        }
    }

    #[test]
    fn test_single_file_init_overwrites_previous_session_and_clear_truncates() {
        let _guard = test_lock();
        set_min_level("info");
        clear();

        let dir = unique_temp_dir("overwrite");
        let path = dir.join("nested").join("session.log");
        init_log_file(path.clone());
        assert_eq!(
            get_log_file_path().as_deref(),
            Some(path.to_string_lossy().as_ref())
        );

        info("boot", "session-one");
        let content1 = fs::read_to_string(&path).unwrap();
        assert!(content1.contains("[INFO] [boot] session-one"));

        // Re-initializing starts a new session and overwrites the same file
        init_log_file(path.clone());
        let content_after_reinit = fs::read_to_string(&path).unwrap();
        assert!(content_after_reinit.is_empty());

        info("boot", "session-two");
        let content2 = fs::read_to_string(&path).unwrap();
        assert!(!content2.contains("session-one"));
        assert!(content2.contains("session-two"));

        clear();
        let content_after_clear = fs::read_to_string(&path).unwrap();
        assert!(content_after_clear.is_empty());

        reset_log_file_state();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_file_compaction_stays_within_512kb() {
        let _guard = test_lock();
        set_min_level("info");
        clear();

        let dir = unique_temp_dir("compact");
        let path = dir.join("session.log");
        init_log_file(path.clone());

        // Each message is ~450 bytes; 1300 entries > 580 KB raw, triggering compaction and eviction
        let payload = "A".repeat(420);
        for i in 0..1300 {
            info("cmp", format!("idx={i:04} {payload}"));
        }

        let meta = fs::metadata(&path).unwrap();
        assert!(
            meta.len() as usize <= MAX_FILE_BYTES,
            "expected file size <= {}, got {}",
            MAX_FILE_BYTES,
            meta.len()
        );
        let content = fs::read_to_string(&path).unwrap();
        assert!(content.contains("idx=1299"));
        assert!(!content.contains("idx=0000"));

        clear();
        reset_log_file_state();
        let _ = fs::remove_dir_all(&dir);
    }
}
