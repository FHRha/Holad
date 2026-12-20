use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub const MAX_ENTRIES: usize = 500;
pub const MAX_MESSAGE_CHARS: usize = 512;
pub const MAX_SCOPE_CHARS: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionLogEntry {
    pub ts_ms: u64,
    pub level: String,
    pub scope: String,
    pub message: String,
}

static LOG_BUFFER: OnceLock<Mutex<VecDeque<SessionLogEntry>>> = OnceLock::new();

fn buffer() -> &'static Mutex<VecDeque<SessionLogEntry>> {
    LOG_BUFFER.get_or_init(|| Mutex::new(VecDeque::with_capacity(MAX_ENTRIES)))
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
    let clean_scope = truncate_chars(scope.trim(), MAX_SCOPE_CHARS);
    let clean_msg = sanitize_message(message.into());

    let entry = SessionLogEntry {
        ts_ms: current_epoch_ms(),
        level: norm_level.to_string(),
        scope: clean_scope,
        message: clean_msg,
    };

    if let Ok(mut guard) = buffer().lock() {
        if guard.len() >= MAX_ENTRIES {
            let overflow = guard.len() + 1 - MAX_ENTRIES;
            for _ in 0..overflow {
                guard.pop_front();
            }
        }
        guard.push_back(entry);
    }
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
    buffer()
        .lock()
        .map(|guard| guard.iter().cloned().collect())
        .unwrap_or_default()
}

pub fn clear() {
    if let Ok(mut guard) = buffer().lock() {
        guard.clear();
    }
}

#[tauri::command]
pub fn app_get_session_logs() -> Vec<SessionLogEntry> {
    get_entries()
}

#[tauri::command]
pub fn app_clear_session_logs() {
    clear();
}

#[tauri::command]
pub fn app_append_session_log(level: String, scope: String, message: String) {
    record(&level, &scope, message);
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
        clear();

        for i in 0..520 {
            info("test", format!("msg-{i}"));
        }

        let entries = get_entries();
        assert_eq!(entries.len(), MAX_ENTRIES);
        assert_eq!(entries.first().unwrap().message, "msg-20");
        assert_eq!(entries.last().unwrap().message, "msg-519");
        clear();
    }

    #[test]
    fn test_clear_empties_buffer() {
        let _guard = test_lock();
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
        clear();
        record("WARNING", "s", "w1");
        record("ERR", "s", "e1");
        record("unknown", "s", "i1");
        let entries = get_entries();
        assert_eq!(entries[0].level, "warn");
        assert_eq!(entries[1].level, "error");
        assert_eq!(entries[2].level, "info");
        clear();
    }
}
