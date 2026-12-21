use std::io::ErrorKind;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::audio::AudioService;
use crate::media_controls::DesktopMediaService;

const READ_TIMEOUT_MS: u64 = 500;
const PING_INTERVAL_SECS: u64 = 20;
const PLAYBACK_STATE_SYNC_INTERVAL_SECS: u64 = 15;
const MAX_BACKOFF_MS: u64 = 30_000;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectAuth {
    pub user: String,
    pub salt: String,
    pub token: String,
    pub url: String,
}

impl std::fmt::Debug for ConnectAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectAuth")
            .field("user", &self.user)
            .field("salt", &"[REDACTED]")
            .field("token", &"[REDACTED]")
            .field("url", &self.url)
            .finish()
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectWsConfig {
    #[serde(alias = "ws_url")]
    pub ws_url: String,
    #[serde(alias = "room_id")]
    pub room_id: String,
    #[serde(alias = "device_id")]
    pub device_id: String,
    #[serde(alias = "device_name")]
    pub device_name: String,
    pub auth: ConnectAuth,
    #[serde(default, alias = "demo_session_id")]
    pub demo_session_id: Option<String>,
    #[serde(default, alias = "holad_server_url")]
    pub holad_server_url: Option<String>,
}

impl std::fmt::Debug for ConnectWsConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectWsConfig")
            .field("ws_url", &self.ws_url)
            .field("room_id", &self.room_id)
            .field("device_id", &self.device_id)
            .field("device_name", &self.device_name)
            .field("auth", &self.auth)
            .field("demo_session_id", &self.demo_session_id.is_some())
            .field("holad_server_url", &self.holad_server_url)
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NativeQueueItem {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: f64,
    #[serde(alias = "stream_url")]
    pub stream_url: String,
    #[serde(default, alias = "cover_url")]
    pub cover_url: Option<String>,
    #[serde(default, alias = "is_unavailable")]
    pub is_unavailable: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeQueueState {
    pub items: Vec<NativeQueueItem>,
    pub current_index: i64,
    pub repeat_mode: String,
    pub is_shuffle: bool,
    #[serde(default)]
    pub is_jam_follower: bool,
    #[serde(default)]
    pub is_speaker_dj: bool,
    #[serde(default)]
    pub is_explicitly_passive: bool,
    #[serde(default)]
    pub last_client_revision: u64,
    #[serde(default)]
    pub native_advanced_since_rev: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAudioTransitionSettings {
    pub crossfade_enabled: bool,
    pub crossfade_duration_secs: f64,
    pub crossfade_curve: String,
    pub crossfade_tension_x: Option<f32>,
    pub crossfade_tension_y: Option<f32>,
    pub gapless_enabled: bool,
    pub preload_enabled: bool,
    pub preload_lookahead_secs: f64,
    pub network_preload_allowed: bool,
    pub volume_multiplier: f32,
}

impl Default for NativeAudioTransitionSettings {
    fn default() -> Self {
        Self {
            crossfade_enabled: false,
            crossfade_duration_secs: 3.0,
            crossfade_curve: "equalPower".to_string(),
            crossfade_tension_x: None,
            crossfade_tension_y: None,
            gapless_enabled: false,
            preload_enabled: true,
            preload_lookahead_secs: 15.0,
            network_preload_allowed: true,
            volume_multiplier: 1.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSleepTimer {
    pub mode: String, // "none" | "time" | "track_end"
    pub end_time_ms: Option<u64>,
}

impl Default for NativeSleepTimer {
    fn default() -> Self {
        Self {
            mode: "none".to_string(),
            end_time_ms: None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct PrematureEofRetryState {
    pub track_url: String,
    pub attempts: u32,
    pub retry_pending: bool,
}

pub const MAX_STREAM_RETRIES: u32 = 4;
pub const STREAM_RETRY_DELAYS_MS: [u64; 4] = [1500, 3000, 6000, 12000];

pub fn is_premature_eof(duration_secs: f64, current_time_secs: f64) -> bool {
    duration_secs > 3.0 && current_time_secs < duration_secs - 2.5
}

pub fn next_stream_retry_delay_ms(attempt: u32) -> Option<u64> {
    STREAM_RETRY_DELAYS_MS.get(attempt as usize).copied()
}

pub fn normalize_sleep_timer_mode(mode: &str) -> String {
    match mode.trim().to_ascii_lowercase().as_str() {
        "time" => "time".to_string(),
        "track_end" | "trackend" => "track_end".to_string(),
        _ => "none".to_string(),
    }
}

fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

static GLOBAL_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

pub fn set_app_handle(app: AppHandle) {
    let _ = GLOBAL_APP_HANDLE.set(app);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePlaybackStateChangedPayload {
    pub is_playing: bool,
    pub position_sec: f64,
    pub track_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeQueueChangedPayload {
    pub current_index: i64,
    pub track_id: Option<String>,
    pub is_playing: bool,
    pub position_sec: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WsEnvelope {
    pub event: String,
    #[serde(default)]
    pub data: serde_json::Value,
}

struct WorkerHandle {
    stop_flag: Arc<AtomicBool>,
    outgoing_tx: Sender<String>,
}

pub struct ConnectWsManager {
    generation: Arc<AtomicU64>,
    worker: Mutex<Option<WorkerHandle>>,
    queue: Arc<Mutex<NativeQueueState>>,
    is_active_device: Arc<AtomicBool>,
    active_config: Arc<Mutex<Option<ConnectWsConfig>>>,
    transition_settings: Arc<Mutex<NativeAudioTransitionSettings>>,
    sleep_timer: Arc<Mutex<NativeSleepTimer>>,
    retry_state: Arc<Mutex<PrematureEofRetryState>>,
    load_token: Arc<AtomicU64>,
    seek_seq: Arc<AtomicU64>,
}

impl Default for ConnectWsManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ConnectWsManager {
    pub fn new() -> Self {
        Self {
            generation: Arc::new(AtomicU64::new(0)),
            worker: Mutex::new(None),
            queue: Arc::new(Mutex::new(NativeQueueState {
                items: Vec::new(),
                current_index: -1,
                repeat_mode: "off".to_string(),
                is_shuffle: false,
                is_jam_follower: false,
                is_speaker_dj: false,
                is_explicitly_passive: false,
                last_client_revision: 0,
                native_advanced_since_rev: false,
            })),
            is_active_device: Arc::new(AtomicBool::new(false)),
            active_config: Arc::new(Mutex::new(None)),
            transition_settings: Arc::new(Mutex::new(NativeAudioTransitionSettings::default())),
            sleep_timer: Arc::new(Mutex::new(NativeSleepTimer::default())),
            retry_state: Arc::new(Mutex::new(PrematureEofRetryState::default())),
            load_token: Arc::new(AtomicU64::new(0)),
            seek_seq: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn stop_current_worker(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.worker.lock() {
            if let Some(handle) = guard.take() {
                handle.stop_flag.store(true, Ordering::SeqCst);
            }
        }
        if let Ok(mut cfg) = self.active_config.lock() {
            *cfg = None;
        }
        self.is_active_device.store(false, Ordering::SeqCst);
    }

    pub fn send_json_event(&self, event: &str, data: serde_json::Value) -> Result<(), String> {
        let envelope = WsEnvelope {
            event: event.to_string(),
            data,
        };
        let text = serde_json::to_string(&envelope).map_err(|e| e.to_string())?;
        let guard = self
            .worker
            .lock()
            .map_err(|_| "Failed to lock ConnectWsManager worker".to_string())?;
        let Some(handle) = guard.as_ref() else {
            return Err("WebSocket is not connected".to_string());
        };
        handle
            .outgoing_tx
            .send(text)
            .map_err(|_| "WebSocket outgoing channel is closed".to_string())
    }
}

pub fn validate_ws_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("WebSocket URL cannot be empty".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("wss://") {
        r
    } else if let Some(r) = lower.strip_prefix("ws://") {
        r
    } else {
        return Err("WebSocket URL must start with ws:// or wss://".to_string());
    };
    if rest.is_empty() || rest.starts_with('/') {
        return Err("WebSocket URL must include a valid host".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn validate_http_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Server URL cannot be empty".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return Err("Server URL must start with http:// or https://".to_string());
    };
    if rest.is_empty() || rest.starts_with('/') {
        return Err("Server URL must include a valid host".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn compute_reconnect_delay_ms(attempt: u32) -> u64 {
    let shift = attempt.min(10);
    let delay = 1000u64.saturating_mul(1u64 << shift);
    delay.min(MAX_BACKOFF_MS)
}

pub fn normalize_repeat_mode(mode: &str) -> String {
    match mode.trim().to_ascii_lowercase().as_str() {
        "all" => "all".to_string(),
        "one" => "one".to_string(),
        _ => "off".to_string(),
    }
}

pub fn compute_next_index(
    len: usize,
    current_index: i64,
    repeat_mode: &str,
    _is_shuffle: bool,
    manual: bool,
) -> Option<usize> {
    if len == 0 || current_index < 0 {
        return None;
    }
    let cur = (current_index as usize).min(len - 1);
    let mode = normalize_repeat_mode(repeat_mode);
    if mode == "one" && !manual {
        return Some(cur);
    }

    if cur + 1 < len {
        Some(cur + 1)
    } else if mode == "all" {
        Some(0)
    } else {
        None
    }
}

pub fn compute_next_available_index(
    items: &[NativeQueueItem],
    current_index: i64,
    repeat_mode: &str,
    manual: bool,
) -> Option<usize> {
    let len = items.len();
    if len == 0 || current_index < 0 {
        return None;
    }
    let cur = (current_index as usize).min(len - 1);
    let mode = normalize_repeat_mode(repeat_mode);
    if mode == "one" && !manual {
        return if items[cur].is_unavailable {
            None
        } else {
            Some(cur)
        };
    }

    for step in 1..=len {
        let candidate = cur + step;
        if candidate < len {
            if !items[candidate].is_unavailable {
                return Some(candidate);
            }
        } else if mode == "all" {
            let wrapped = candidate % len;
            if !items[wrapped].is_unavailable {
                return Some(wrapped);
            }
        } else {
            break;
        }
    }
    None
}

pub fn compute_prev_index(len: usize, current_index: i64, repeat_mode: &str) -> Option<usize> {
    if len == 0 {
        return None;
    }
    let mode = normalize_repeat_mode(repeat_mode);
    if current_index <= 0 {
        if mode == "all" {
            Some(len - 1)
        } else {
            Some(0)
        }
    } else {
        Some((current_index as usize - 1).min(len - 1))
    }
}

pub fn compute_prev_available_index(
    items: &[NativeQueueItem],
    current_index: i64,
    repeat_mode: &str,
) -> Option<usize> {
    let len = items.len();
    if len == 0 {
        return None;
    }
    let mode = normalize_repeat_mode(repeat_mode);
    let cur = if current_index <= 0 {
        if mode == "all" {
            len
        } else {
            return items.iter().position(|i| !i.is_unavailable);
        }
    } else {
        (current_index as usize).min(len - 1)
    };

    for step in 1..=len {
        if cur >= step {
            let candidate = cur - step;
            if !items[candidate].is_unavailable {
                return Some(candidate);
            }
        } else if mode == "all" {
            let wrapped = (cur + len - (step % len)) % len;
            if !items[wrapped].is_unavailable {
                return Some(wrapped);
            }
        } else {
            break;
        }
    }
    None
}

fn configure_socket_timeout(socket: &WebSocket<MaybeTlsStream<TcpStream>>) {
    let timeout = Some(Duration::from_millis(READ_TIMEOUT_MS));
    match socket.get_ref() {
        MaybeTlsStream::Plain(tcp) => {
            let _ = tcp.set_read_timeout(timeout);
        }
        MaybeTlsStream::Rustls(tls) => {
            let _ = tls.get_ref().set_read_timeout(timeout);
        }
        _ => {}
    }
}

fn is_would_block_or_timeout(err: &tungstenite::Error) -> bool {
    match err {
        tungstenite::Error::Io(io_err) => matches!(
            io_err.kind(),
            ErrorKind::WouldBlock | ErrorKind::TimedOut
        ),
        _ => false,
    }
}

fn build_join_room_message(config: &ConnectWsConfig) -> Result<String, String> {
    let mut data = serde_json::json!({
        "roomId": config.room_id,
        "deviceId": config.device_id,
        "deviceName": config.device_name,
        "auth": {
            "user": config.auth.user,
            "salt": config.auth.salt,
            "token": config.auth.token,
            "url": config.auth.url,
        }
    });
    if let Some(ref demo_id) = config.demo_session_id {
        if !demo_id.trim().is_empty() {
            data["demoSessionId"] = serde_json::Value::String(demo_id.clone());
        }
    }
    let envelope = WsEnvelope {
        event: "holad_joinRoom".to_string(),
        data,
    };
    serde_json::to_string(&envelope).map_err(|e| e.to_string())
}

fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", byte));
            }
        }
    }
    out
}

fn post_playback_state_sync(
    config: &ConnectWsConfig,
    queue_state: &NativeQueueState,
    track_id: Option<&str>,
    is_playing: bool,
    position_sec: f64,
    volume: f32,
) {
    if queue_state.is_jam_follower
        || queue_state.items.is_empty()
        || queue_state.current_index < 0
        || track_id.is_none()
    {
        return;
    }
    let Some(ref raw_server_url) = config.holad_server_url else {
        return;
    };
    let Ok(base_url) = validate_http_url(raw_server_url) else {
        return;
    };
    let endpoint = format!("{}/api/playback-state", base_url);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let body = serde_json::json!({
        "songId": track_id,
        "currentIndex": queue_state.current_index,
        "position": position_sec,
        "isPlaying": is_playing,
        "isShuffled": queue_state.is_shuffle,
        "repeatMode": queue_state.repeat_mode,
        "volume": volume,
        "updatedAt": now_ms,
    });

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(5))
        .build();

    let mut req = agent
        .post(&endpoint)
        .set("Content-Type", "application/json")
        .set("x-user", &encode_uri_component(&config.auth.user))
        .set("x-token", &encode_uri_component(&config.auth.token))
        .set("x-salt", &encode_uri_component(&config.auth.salt))
        .set("x-url", &encode_uri_component(&config.auth.url));

    if let Some(ref demo_id) = config.demo_session_id {
        if !demo_id.trim().is_empty() {
            req = req.set("x-demo-session", demo_id);
        }
    }

    let body_str = body.to_string();
    if let Err(e) = req.send_string(&body_str) {
        log::debug!("[ConnectWS] Failed to POST /api/playback-state: {}", e);
    }
}

#[cfg(target_os = "android")]
fn update_android_media_service(
    item: &NativeQueueItem,
    is_playing: bool,
    position_sec: f64,
    playback_rate: f32,
    is_streaming: bool,
) {
    let ctx = ndk_context::android_context();
    let vm_ptr = ctx.vm();
    let ctx_ptr = ctx.context();
    if vm_ptr.is_null() || ctx_ptr.is_null() {
        return;
    }
    let Ok(vm) = (unsafe { jni::JavaVM::from_raw(vm_ptr as *mut jni::sys::JavaVM) }) else {
        return;
    };
    let Ok(mut env) = vm.attach_current_thread() else {
        return;
    };

    let result: Result<(), jni::errors::Error> = (|| {
        let context_obj = std::mem::ManuallyDrop::new(unsafe {
            jni::objects::JObject::from_raw(ctx_ptr as jni::sys::jobject)
        });
        let class_loader = env
            .call_method(&*context_obj, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let class_name = env.new_string("com.holad.app.MediaService")?;
        let service_cls_obj = env
            .call_method(
                &class_loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[jni::objects::JValue::Object(&class_name)],
            )?
            .l()?;
        let service_cls: jni::objects::JClass = service_cls_obj.into();

        let title_j = env.new_string(&item.title)?;
        let artist_j = env.new_string(&item.artist)?;
        let album_j = env.new_string(&item.album)?;
        let cover_j: jni::objects::JObject = match item.cover_url.as_deref() {
            Some(url) if !url.is_empty() => env.new_string(url)?.into(),
            _ => jni::objects::JObject::null(),
        };

        env.call_static_method(
            service_cls,
            "updateFromNative",
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;DZDFZ)V",
            &[
                jni::objects::JValue::Object(&title_j),
                jni::objects::JValue::Object(&artist_j),
                jni::objects::JValue::Object(&album_j),
                jni::objects::JValue::Object(&cover_j),
                jni::objects::JValue::Double(item.duration),
                jni::objects::JValue::Bool(if is_playing { 1 } else { 0 }),
                jni::objects::JValue::Double(position_sec),
                jni::objects::JValue::Float(playback_rate),
                jni::objects::JValue::Bool(if is_streaming { 1 } else { 0 }),
            ],
        )?;
        Ok(())
    })();

    if let Err(e) = result {
        log::warn!("[ConnectWS] update_android_media_service failed: {}", e);
        crate::session_log::warn("MediaJNI", format!("update_android_media_service failed: {}", e));
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
    }
}

#[cfg(target_os = "android")]
fn set_android_connect_active(active: bool) {
    let ctx = ndk_context::android_context();
    let vm_ptr = ctx.vm();
    let ctx_ptr = ctx.context();
    if vm_ptr.is_null() || ctx_ptr.is_null() {
        return;
    }
    let Ok(vm) = (unsafe { jni::JavaVM::from_raw(vm_ptr as *mut jni::sys::JavaVM) }) else {
        return;
    };
    let Ok(mut env) = vm.attach_current_thread() else {
        return;
    };

    let result: Result<(), jni::errors::Error> = (|| {
        let context_obj = std::mem::ManuallyDrop::new(unsafe {
            jni::objects::JObject::from_raw(ctx_ptr as jni::sys::jobject)
        });
        let class_loader = env
            .call_method(&*context_obj, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let class_name = env.new_string("com.holad.app.MediaService")?;
        let service_cls_obj = env
            .call_method(
                &class_loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[jni::objects::JValue::Object(&class_name)],
            )?
            .l()?;
        let service_cls: jni::objects::JClass = service_cls_obj.into();

        env.call_static_method(
            service_cls,
            "setConnectActive",
            "(Z)V",
            &[jni::objects::JValue::Bool(if active { 1 } else { 0 })],
        )?;
        Ok(())
    })();

    if let Err(e) = result {
        log::warn!("[ConnectWS] set_android_connect_active({}) failed: {}", active, e);
        crate::session_log::warn(
            "MediaJNI",
            format!("set_android_connect_active({}) failed: {}", active, e),
        );
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
    } else {
        crate::session_log::info("MediaJNI", format!("set_android_connect_active({})", active));
    }
}

fn update_media_controls_for_item(app: &AppHandle, item: &NativeQueueItem, is_playing: bool, position_sec: f64) {
    if let Some(media) = app.try_state::<DesktopMediaService>() {
        let _ = media.set_metadata(
            Some(&item.title),
            Some(&item.artist),
            Some(&item.album),
            if item.duration > 0.0 {
                Some(item.duration)
            } else {
                None
            },
            item.cover_url.as_deref(),
        );
        let _ = media.set_playback_state(is_playing, Some(position_sec));
    }
    #[cfg(target_os = "android")]
    {
        let playback_rate = app
            .try_state::<AudioService>()
            .map(|s| s.player().get_state().playback_rate)
            .unwrap_or(1.0);
        let is_streaming = item.stream_url.starts_with("http://")
            || item.stream_url.starts_with("https://");
        update_android_media_service(item, is_playing, position_sec, playback_rate, is_streaming);
    }
}

pub fn sync_media_controls_from_state(app: &AppHandle, state: &crate::audio::player::AudioState) {
    let Some(manager) = app.try_state::<ConnectWsManager>() else {
        return;
    };
    let item_opt = manager.queue.lock().ok().and_then(|guard| {
        if let Some(ref url) = state.url {
            if let Some(found) = guard.items.iter().find(|i| !i.stream_url.is_empty() && i.stream_url == *url) {
                return Some(found.clone());
            }
        }
        if guard.current_index >= 0 {
            guard.items.get(guard.current_index as usize).cloned()
        } else {
            None
        }
    });
    if let Some(item) = item_opt {
        update_media_controls_for_item(app, &item, state.is_playing, state.current_time);
    }
}

pub fn cancel_pending_native_loads(app: &AppHandle) {
    if let Some(manager) = app.try_state::<ConnectWsManager>() {
        manager.load_token.fetch_add(1, Ordering::SeqCst);
    }
}

pub fn reset_retry_state(app: &AppHandle) {
    if let Some(manager) = app.try_state::<ConnectWsManager>() {
        reset_retry_state_guard(&manager.retry_state);
    }
}

fn reset_retry_state_guard(retry_state: &Arc<Mutex<PrematureEofRetryState>>) {
    if let Ok(mut retry) = retry_state.lock() {
        *retry = PrematureEofRetryState::default();
    }
}

pub fn should_abort_native_load(
    load_token: &AtomicU64,
    my_token: u64,
    expected_generation: Option<u64>,
    current_generation: u64,
) -> bool {
    if load_token.load(Ordering::Acquire) != my_token {
        return true;
    }
    if let Some(exp) = expected_generation {
        if current_generation != exp {
            return true;
        }
    }
    false
}

pub fn should_abort_seek(seq: &AtomicU64, my_seq: u64) -> bool {
    seq.load(Ordering::Acquire) != my_seq
}

fn build_native_seek_payload(
    current_item: Option<&NativeQueueItem>,
    state: &crate::audio::player::AudioState,
    error: Option<String>,
) -> NativePlaybackStateChangedPayload {
    NativePlaybackStateChangedPayload {
        is_playing: state.is_playing,
        position_sec: state.current_time,
        track_id: current_item.map(|i| i.id.clone()),
        error,
    }
}

fn run_native_seek_with_error_reporting(
    app: &AppHandle,
    player: &crate::audio::player::AudioPlayer,
    current_item: Option<&NativeQueueItem>,
    pos: f64,
    sync_ctx: Option<(&Arc<AtomicBool>, &Arc<Mutex<Option<ConnectWsConfig>>>, NativeQueueState)>,
) {
    let (state, error) = match player.seek(pos) {
        Ok(st) => (st, None),
        Err(e) => {
            log::warn!("[ConnectWS] Native seek to {:.3}s failed: {}", pos, e);
            (player.get_state(), Some(e))
        }
    };
    if let Some(item) = current_item {
        update_media_controls_for_item(app, item, state.is_playing, state.current_time);
    }
    let payload = build_native_seek_payload(current_item, &state, error);
    let track_id = payload.track_id.clone();
    let _ = app.emit("native-playback-state-changed", payload);
    if let Some((is_active, active_cfg, q_snap)) = sync_ctx {
        spawn_background_playback_state_sync(
            is_active,
            active_cfg,
            q_snap,
            track_id,
            state.is_playing,
            state.current_time,
            state.volume,
        );
    }
}

fn load_queue_index_async(
    app: AppHandle,
    queue_arc: Arc<Mutex<NativeQueueState>>,
    is_active_device: Arc<AtomicBool>,
    active_config: Arc<Mutex<Option<ConnectWsConfig>>>,
    load_token: Arc<AtomicU64>,
    next_index: usize,
) {
    load_queue_index_with_transition(
        app,
        queue_arc,
        is_active_device,
        active_config,
        load_token,
        next_index,
        None,
        None,
    );
}

fn load_queue_index_with_transition(
    app: AppHandle,
    queue_arc: Arc<Mutex<NativeQueueState>>,
    is_active_device: Arc<AtomicBool>,
    active_config: Arc<Mutex<Option<ConnectWsConfig>>>,
    load_token: Arc<AtomicU64>,
    next_index: usize,
    crossfade_opts: Option<(f64, String, Option<f32>, Option<f32>)>,
    expected_generation: Option<u64>,
) {
    let (item, queue_snapshot) = {
        let Ok(mut guard) = queue_arc.lock() else {
            return;
        };
        if next_index >= guard.items.len() {
            return;
        }
        guard.current_index = next_index as i64;
        guard.native_advanced_since_rev = true;
        (guard.items[next_index].clone(), guard.clone())
    };

    let my_token = load_token.fetch_add(1, Ordering::SeqCst) + 1;

    if let Some(manager) = app.try_state::<ConnectWsManager>() {
        reset_retry_state_guard(&manager.retry_state);
    }

    let payload = NativeQueueChangedPayload {
        current_index: next_index as i64,
        track_id: Some(item.id.clone()),
        is_playing: true,
        position_sec: 0.0,
    };
    let _ = app.emit("native-queue-changed", &payload);
    update_media_controls_for_item(&app, &item, true, 0.0);
    crate::session_log::info(
        "ConnectWS",
        format!(
            "load_queue_index start idx={} id={} crossfade={}",
            next_index,
            item.id,
            crossfade_opts.is_some()
        ),
    );

    std::thread::Builder::new()
        .name("holad-native-queue-load".to_string())
        .spawn(move || {
            if let Some(audio_service) = app.try_state::<AudioService>() {
                audio_service.start_ticker_if_needed(app.clone());
                let player = audio_service.player();
                let current_gen = player.get_state().generation;
                if should_abort_native_load(&load_token, my_token, expected_generation, current_gen)
                {
                    log::debug!(
                        "[ConnectWS] Aborting stale native load (token={}, current_gen={}, expected_gen={:?})",
                        my_token,
                        current_gen,
                        expected_generation
                    );
                    crate::session_log::info(
                        "ConnectWS",
                        format!(
                            "load_queue_index abort idx={} id={} token={} gen={}",
                            next_index, item.id, my_token, current_gen
                        ),
                    );
                    return;
                }
                let res = if let Some((dur, curve, tx, ty)) = crossfade_opts {
                    player.crossfade(&item.stream_url, dur, Some(curve.as_str()), tx, ty)
                } else {
                    player.load_source(&item.stream_url, true, None)
                };
                match res {
                    Ok(state) => {
                        crate::session_log::info(
                            "ConnectWS",
                            format!(
                                "load_queue_index ok idx={} id={} dur={:.1}s",
                                next_index, item.id, state.duration
                            ),
                        );
                        let _ = app.emit("playback-state-changed", state.clone());
                        if is_active_device.load(Ordering::Acquire) && !queue_snapshot.is_jam_follower {
                            if let Ok(cfg_guard) = active_config.lock() {
                                if let Some(ref cfg) = *cfg_guard {
                                    post_playback_state_sync(
                                        cfg,
                                        &queue_snapshot,
                                        Some(&item.id),
                                        state.is_playing,
                                        state.current_time,
                                        state.volume,
                                    );
                                }
                            }
                        }
                    }
                    Err(e) => {
                        log::warn!("[ConnectWS] Native queue load_source failed: {}", e);
                        crate::session_log::error(
                            "ConnectWS",
                            format!("load_queue_index err idx={} id={}: {}", next_index, item.id, e),
                        );
                        update_media_controls_for_item(&app, &item, false, 0.0);
                        let _ = app.emit(
                            "native-playback-state-changed",
                            NativePlaybackStateChangedPayload {
                                is_playing: false,
                                position_sec: 0.0,
                                track_id: Some(item.id.clone()),
                                error: Some(e),
                            },
                        );
                        let _ = app.emit(
                            "native-queue-changed",
                            NativeQueueChangedPayload {
                                current_index: next_index as i64,
                                track_id: Some(item.id.clone()),
                                is_playing: false,
                                position_sec: 0.0,
                            },
                        );
                    }
                }
            }
        })
        .ok();
}

pub fn is_native_playback_controller(app: &AppHandle) -> bool {
    let Some(manager) = app.try_state::<ConnectWsManager>() else {
        return false;
    };
    let Ok(guard) = manager.queue.lock() else {
        return false;
    };
    !guard.is_explicitly_passive
        && !guard.is_jam_follower
        && !guard.is_speaker_dj
        && !guard.items.is_empty()
}

pub fn get_native_transition_settings(app: &AppHandle) -> NativeAudioTransitionSettings {
    app.try_state::<ConnectWsManager>()
        .and_then(|m| m.transition_settings.lock().ok().map(|g| g.clone()))
        .unwrap_or_default()
}

pub fn get_next_queue_item(app: &AppHandle) -> Option<(usize, NativeQueueItem)> {
    let manager = app.try_state::<ConnectWsManager>()?;
    let guard = manager.queue.lock().ok()?;
    let idx = compute_next_available_index(&guard.items, guard.current_index, &guard.repeat_mode, false)?;
    Some((idx, guard.items[idx].clone()))
}

pub fn trigger_native_crossfade_advance(
    app: &AppHandle,
    next_index: usize,
    duration_secs: f64,
    curve: String,
    tension_x: Option<f32>,
    tension_y: Option<f32>,
    expected_generation: Option<u64>,
) {
    let Some(manager) = app.try_state::<ConnectWsManager>() else {
        return;
    };
    load_queue_index_with_transition(
        app.clone(),
        Arc::clone(&manager.queue),
        Arc::clone(&manager.is_active_device),
        Arc::clone(&manager.active_config),
        Arc::clone(&manager.load_token),
        next_index,
        Some((duration_secs, curve, tension_x, tension_y)),
        expected_generation,
    );
}

pub fn handle_native_gapless_transition(app: &AppHandle, state: &crate::audio::player::AudioState) {
    let Some(manager) = app.try_state::<ConnectWsManager>() else {
        return;
    };
    let (item_opt, queue_snapshot, new_index) = {
        let Ok(mut guard) = manager.queue.lock() else {
            return;
        };
        if guard.items.is_empty() {
            return;
        }
        let target_idx = if let Some(ref url) = state.url {
            guard
                .items
                .iter()
                .position(|i| &i.stream_url == url)
                .or_else(|| {
                    compute_next_available_index(
                        &guard.items,
                        guard.current_index,
                        &guard.repeat_mode,
                        false,
                    )
                })
        } else {
            compute_next_available_index(
                &guard.items,
                guard.current_index,
                &guard.repeat_mode,
                false,
            )
        };
        let Some(idx) = target_idx else {
            return;
        };
        guard.current_index = idx as i64;
        guard.native_advanced_since_rev = true;
        (Some(guard.items[idx].clone()), guard.clone(), idx as i64)
    };

    if let Ok(mut retry) = manager.retry_state.lock() {
        *retry = PrematureEofRetryState::default();
    }

    if let Some(ref item) = item_opt {
        let _ = app.emit(
            "native-queue-changed",
            NativeQueueChangedPayload {
                current_index: new_index,
                track_id: Some(item.id.clone()),
                is_playing: state.is_playing,
                position_sec: state.current_time,
            },
        );
        update_media_controls_for_item(app, item, state.is_playing, state.current_time);
        spawn_background_playback_state_sync(
            &manager.is_active_device,
            &manager.active_config,
            queue_snapshot,
            Some(item.id.clone()),
            state.is_playing,
            state.current_time,
            state.volume,
        );
    }
}

pub fn check_native_sleep_timer(app: &AppHandle) -> bool {
    let Some(manager) = app.try_state::<ConnectWsManager>() else {
        return false;
    };
    let should_trigger = {
        let Ok(mut timer) = manager.sleep_timer.lock() else {
            return false;
        };
        if timer.mode == "time" {
            if let Some(end_ms) = timer.end_time_ms {
                if current_epoch_ms() >= end_ms {
                    timer.mode = "none".to_string();
                    timer.end_time_ms = None;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        }
    };

    if !should_trigger {
        return false;
    }

    let (current_item, queue_snapshot) = {
        let Ok(guard) = manager.queue.lock() else {
            return false;
        };
        let item = if guard.current_index >= 0 {
            guard.items.get(guard.current_index as usize).cloned()
        } else {
            None
        };
        (item, guard.clone())
    };

    if let Some(audio_service) = app.try_state::<AudioService>() {
        let player = audio_service.player();
        let state = player.pause().unwrap_or_else(|_| player.get_state());
        if let Some(ref item) = current_item {
            update_media_controls_for_item(app, item, false, state.current_time);
        }
        let track_id = current_item.as_ref().map(|i| i.id.clone());
        let _ = app.emit(
            "native-playback-state-changed",
            NativePlaybackStateChangedPayload {
                is_playing: false,
                position_sec: state.current_time,
                track_id: track_id.clone(),
                error: None,
            },
        );
        spawn_background_playback_state_sync(
            &manager.is_active_device,
            &manager.active_config,
            queue_snapshot,
            track_id,
            false,
            state.current_time,
            state.volume,
        );
    }

    let _ = app.emit("native-sleep-timer-ended", serde_json::json!({}));
    true
}

pub fn decide_native_track_ended_next_index(
    _is_active_device: bool,
    queue: &NativeQueueState,
) -> Option<usize> {
    if queue.is_explicitly_passive
        || queue.is_jam_follower
        || queue.is_speaker_dj
        || queue.items.is_empty()
    {
        return None;
    }
    compute_next_available_index(
        &queue.items,
        queue.current_index,
        &queue.repeat_mode,
        false,
    )
}

pub fn handle_native_track_ended(app: &AppHandle) -> bool {
    let Some(manager) = app.try_state::<ConnectWsManager>() else {
        return false;
    };

    // Check track_end sleep timer first
    let track_end_timer_triggered = {
        let Ok(mut timer) = manager.sleep_timer.lock() else {
            return false;
        };
        if timer.mode == "track_end" {
            timer.mode = "none".to_string();
            timer.end_time_ms = None;
            true
        } else {
            false
        }
    };

    if track_end_timer_triggered {
        let (current_item, queue_snapshot) = manager
            .queue
            .lock()
            .ok()
            .map(|g| {
                let item = if g.current_index >= 0 {
                    g.items.get(g.current_index as usize).cloned()
                } else {
                    None
                };
                (item, g.clone())
            })
            .unwrap_or_else(|| (None, NativeQueueState::default()));
        let (pos, vol) = app
            .try_state::<AudioService>()
            .map(|s| {
                let st = s.player().get_state();
                (st.current_time, st.volume)
            })
            .unwrap_or((0.0, 1.0));
        if let Some(ref item) = current_item {
            update_media_controls_for_item(app, item, false, pos);
        }
        let track_id = current_item.as_ref().map(|i| i.id.clone());
        let _ = app.emit(
            "native-playback-state-changed",
            NativePlaybackStateChangedPayload {
                is_playing: false,
                position_sec: pos,
                track_id: track_id.clone(),
                error: None,
            },
        );
        spawn_background_playback_state_sync(
            &manager.is_active_device,
            &manager.active_config,
            queue_snapshot,
            track_id,
            false,
            pos,
            vol,
        );
        let _ = app.emit("native-sleep-timer-ended", serde_json::json!({}));
        return true;
    }

    let is_active = manager.is_active_device.load(Ordering::Acquire);
    let (is_eligible, current_item, next_idx) = {
        let Ok(guard) = manager.queue.lock() else {
            return false;
        };
        if guard.is_explicitly_passive
            || guard.is_jam_follower
            || guard.is_speaker_dj
            || guard.items.is_empty()
        {
            (false, None, None)
        } else {
            let cur_item = if guard.current_index >= 0 {
                guard.items.get(guard.current_index as usize).cloned()
            } else {
                None
            };
            (
                true,
                cur_item,
                decide_native_track_ended_next_index(is_active, &guard),
            )
        }
    };

    if !is_eligible {
        return false;
    }

    // Premature EOF guard with bounded exponential retry recovery
    if let (Some(audio_service), Some(ref cur_item)) =
        (app.try_state::<AudioService>(), &current_item)
    {
        let st = audio_service.player().get_state();
        if is_premature_eof(st.duration, st.current_time) && !cur_item.stream_url.is_empty() {
            let retry_plan = {
                if let Ok(mut retry) = manager.retry_state.lock() {
                    if retry.track_url != cur_item.stream_url {
                        retry.track_url = cur_item.stream_url.clone();
                        retry.attempts = 0;
                        retry.retry_pending = false;
                    }
                    if retry.retry_pending {
                        Some(None) // already retrying
                    } else if let Some(delay_ms) = next_stream_retry_delay_ms(retry.attempts) {
                        retry.attempts += 1;
                        retry.retry_pending = true;
                        Some(Some((delay_ms, retry.attempts)))
                    } else {
                        // Max retries exhausted -> reset and fall through to skip/stop
                        *retry = PrematureEofRetryState::default();
                        None
                    }
                } else {
                    None
                }
            };

            if let Some(plan) = retry_plan {
                if let Some((delay_ms, attempt_num)) = plan {
                    log::warn!(
                        "[ConnectWS] Premature EOF detected ({:.1}s / {:.1}s) for '{}'; scheduling retry #{} in {}ms",
                        st.current_time,
                        st.duration,
                        cur_item.id,
                        attempt_num,
                        delay_ms
                    );
                    crate::session_log::warn(
                        "ConnectWS",
                        format!(
                            "premature EOF ({:.1}s/{:.1}s) id={} retry #{} in {}ms",
                            st.current_time, st.duration, cur_item.id, attempt_num, delay_ms
                        ),
                    );
                    let app_clone = app.clone();
                    let retry_arc = Arc::clone(&manager.retry_state);
                    let url_clone = cur_item.stream_url.clone();
                    let item_clone = cur_item.clone();
                    let resume_pos = st.current_time;
                    let expected_gen = st.generation;
                    std::thread::Builder::new()
                        .name("holad-stream-retry".to_string())
                        .spawn(move || {
                            std::thread::sleep(Duration::from_millis(delay_ms));
                            if let Ok(mut r) = retry_arc.lock() {
                                r.retry_pending = false;
                            }
                            let Some(svc) = app_clone.try_state::<AudioService>() else {
                                return;
                            };
                            let player = svc.player();
                            let latest = player.get_state();
                            if latest.generation != expected_gen
                                || latest.status == crate::audio::player::PlaybackStatus::Paused
                                || latest.status == crate::audio::player::PlaybackStatus::Idle
                            {
                                return;
                            }
                            match player.load_source(&url_clone, true, Some(resume_pos)) {
                                Ok(new_state) => {
                                    update_media_controls_for_item(
                                        &app_clone,
                                        &item_clone,
                                        new_state.is_playing,
                                        new_state.current_time,
                                    );
                                    let _ = app_clone.emit("playback-state-changed", new_state.clone());
                                    let _ = app_clone.emit(
                                        "native-playback-state-changed",
                                        NativePlaybackStateChangedPayload {
                                            is_playing: new_state.is_playing,
                                            position_sec: new_state.current_time,
                                            track_id: Some(item_clone.id.clone()),
                                            error: None,
                                        },
                                    );
                                }
                                Err(e) => {
                                    log::warn!(
                                        "[ConnectWS] Stream retry #{} failed: {}",
                                        attempt_num,
                                        e
                                    );
                                    update_media_controls_for_item(
                                        &app_clone,
                                        &item_clone,
                                        false,
                                        resume_pos,
                                    );
                                    let _ = app_clone.emit(
                                        "native-playback-state-changed",
                                        NativePlaybackStateChangedPayload {
                                            is_playing: false,
                                            position_sec: resume_pos,
                                            track_id: Some(item_clone.id.clone()),
                                            error: Some(e),
                                        },
                                    );
                                }
                            }
                        })
                        .ok();
                }
                return true;
            }
        } else if let Ok(mut retry) = manager.retry_state.lock() {
            *retry = PrematureEofRetryState::default();
        }
    }

    if let Some(idx) = next_idx {
        crate::session_log::info("ConnectWS", format!("track_ended advance -> idx={}", idx));
        load_queue_index_async(
            app.clone(),
            Arc::clone(&manager.queue),
            Arc::clone(&manager.is_active_device),
            Arc::clone(&manager.active_config),
            Arc::clone(&manager.load_token),
            idx,
        );
        true
    } else {
        if let Ok(guard) = manager.queue.lock() {
            let track_id = if guard.current_index >= 0 {
                guard
                    .items
                    .get(guard.current_index as usize)
                    .map(|i| i.id.clone())
            } else {
                None
            };
            let _ = app.emit(
                "native-queue-changed",
                NativeQueueChangedPayload {
                    current_index: guard.current_index,
                    track_id,
                    is_playing: false,
                    position_sec: 0.0,
                },
            );
        }
        false
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum NativeMediaActionPlan {
    Unhandled,
    LoadIndex(usize),
    Play,
    Pause,
    Stop,
    Duck,
    Unduck,
    Seek(f64),
}

pub fn plan_native_media_action(
    queue: &NativeQueueState,
    action: &str,
    seek_time_sec: Option<f64>,
) -> NativeMediaActionPlan {
    if queue.items.is_empty() || queue.current_index < 0 || queue.is_jam_follower {
        return NativeMediaActionPlan::Unhandled;
    }
    match action {
        "nexttrack" => match compute_next_available_index(
            &queue.items,
            queue.current_index,
            &queue.repeat_mode,
            true,
        ) {
            Some(idx) => NativeMediaActionPlan::LoadIndex(idx),
            None => NativeMediaActionPlan::Unhandled,
        },
        "previoustrack" => {
            match compute_prev_available_index(&queue.items, queue.current_index, &queue.repeat_mode)
            {
                Some(idx) => NativeMediaActionPlan::LoadIndex(idx),
                None => NativeMediaActionPlan::Unhandled,
            }
        }
        "play" => NativeMediaActionPlan::Play,
        "pause" => NativeMediaActionPlan::Pause,
        "stop" => NativeMediaActionPlan::Stop,
        "duck" => NativeMediaActionPlan::Duck,
        "unduck" => NativeMediaActionPlan::Unduck,
        "seekto" => match seek_time_sec {
            Some(sec) if sec.is_finite() && sec >= 0.0 => NativeMediaActionPlan::Seek(sec),
            _ => NativeMediaActionPlan::Unhandled,
        },
        _ => NativeMediaActionPlan::Unhandled,
    }
}

fn spawn_background_playback_state_sync(
    is_active_device: &Arc<AtomicBool>,
    active_config: &Arc<Mutex<Option<ConnectWsConfig>>>,
    queue_snapshot: NativeQueueState,
    track_id: Option<String>,
    is_playing: bool,
    position_sec: f64,
    volume: f32,
) {
    if !is_active_device.load(Ordering::Acquire)
        || queue_snapshot.is_jam_follower
        || queue_snapshot.items.is_empty()
        || queue_snapshot.current_index < 0
        || track_id.is_none()
    {
        return;
    }
    let cfg_opt = active_config.lock().ok().and_then(|g| g.clone());
    let Some(cfg) = cfg_opt else {
        return;
    };
    std::thread::Builder::new()
        .name("holad-playback-state-sync".to_string())
        .spawn(move || {
            post_playback_state_sync(
                &cfg,
                &queue_snapshot,
                track_id.as_deref(),
                is_playing,
                position_sec,
                volume,
            );
        })
        .ok();
}

pub fn handle_native_media_action(action: &str, seek_time_sec: Option<f64>) -> bool {
    let Some(app) = GLOBAL_APP_HANDLE.get().cloned() else {
        return false;
    };
    let Some(manager) = app.try_state::<ConnectWsManager>() else {
        return false;
    };

    let (plan, current_item, queue_snapshot) = {
        let Ok(guard) = manager.queue.lock() else {
            return false;
        };
        let plan = plan_native_media_action(&guard, action, seek_time_sec);
        let current_item = if guard.current_index >= 0 {
            guard.items.get(guard.current_index as usize).cloned()
        } else {
            None
        };
        (plan, current_item, guard.clone())
    };

    crate::session_log::info(
        "MediaAction",
        match seek_time_sec {
            Some(sec) => format!("action={} seek={:.2}s plan={:?}", action, sec, plan),
            None => format!("action={} plan={:?}", action, plan),
        },
    );

    match plan {
        NativeMediaActionPlan::Unhandled => false,
        NativeMediaActionPlan::LoadIndex(idx) => {
            load_queue_index_async(
                app.clone(),
                Arc::clone(&manager.queue),
                Arc::clone(&manager.is_active_device),
                Arc::clone(&manager.active_config),
                Arc::clone(&manager.load_token),
                idx,
            );
            true
        }
        NativeMediaActionPlan::Play => {
            let Some(audio_service) = app.try_state::<AudioService>() else {
                return false;
            };
            audio_service.start_ticker_if_needed(app.clone());
            let player = audio_service.player();
            match player.play() {
                Ok(state) => {
                    if let Some(ref item) = current_item {
                        update_media_controls_for_item(
                            &app,
                            item,
                            state.is_playing,
                            state.current_time,
                        );
                    }
                    let track_id = current_item.as_ref().map(|i| i.id.clone());
                    let _ = app.emit(
                        "native-playback-state-changed",
                        NativePlaybackStateChangedPayload {
                            is_playing: state.is_playing,
                            position_sec: state.current_time,
                            track_id: track_id.clone(),
                            error: None,
                        },
                    );
                    spawn_background_playback_state_sync(
                        &manager.is_active_device,
                        &manager.active_config,
                        queue_snapshot,
                        track_id,
                        state.is_playing,
                        state.current_time,
                        state.volume,
                    );
                }
                Err(err) => {
                    log::warn!("[ConnectWS] Native play failed ({}), reloading current item", err);
                    let saved_pos = player.get_state().current_time;
                    if let Some(item) = current_item {
                        let app_clone = app.clone();
                        let is_active = Arc::clone(&manager.is_active_device);
                        let active_cfg = Arc::clone(&manager.active_config);
                        std::thread::Builder::new()
                            .name("holad-native-play-reload".to_string())
                            .spawn(move || {
                                match player.load_source(&item.stream_url, true, Some(saved_pos)) {
                                    Ok(state) => {
                                        update_media_controls_for_item(
                                            &app_clone,
                                            &item,
                                            state.is_playing,
                                            state.current_time,
                                        );
                                        let _ = app_clone.emit("playback-state-changed", state.clone());
                                        let _ = app_clone.emit(
                                            "native-playback-state-changed",
                                            NativePlaybackStateChangedPayload {
                                                is_playing: state.is_playing,
                                                position_sec: state.current_time,
                                                track_id: Some(item.id.clone()),
                                                error: None,
                                            },
                                        );
                                        spawn_background_playback_state_sync(
                                            &is_active,
                                            &active_cfg,
                                            queue_snapshot,
                                            Some(item.id.clone()),
                                            state.is_playing,
                                            state.current_time,
                                            state.volume,
                                        );
                                    }
                                    Err(load_err) => {
                                        log::warn!("[ConnectWS] Reload on play failed: {}", load_err);
                                        update_media_controls_for_item(
                                            &app_clone,
                                            &item,
                                            false,
                                            saved_pos,
                                        );
                                        let _ = app_clone.emit(
                                            "native-playback-state-changed",
                                            NativePlaybackStateChangedPayload {
                                                is_playing: false,
                                                position_sec: saved_pos,
                                                track_id: Some(item.id.clone()),
                                                error: Some(load_err),
                                            },
                                        );
                                    }
                                }
                            })
                            .ok();
                    } else {
                        let _ = app.emit(
                            "native-playback-state-changed",
                            NativePlaybackStateChangedPayload {
                                is_playing: false,
                                position_sec: saved_pos,
                                track_id: None,
                                error: Some(err),
                            },
                        );
                    }
                }
            }
            true
        }
        NativeMediaActionPlan::Pause => {
            manager.load_token.fetch_add(1, Ordering::SeqCst);
            let Some(audio_service) = app.try_state::<AudioService>() else {
                return false;
            };
            let player = audio_service.player();
            let state = player.pause().unwrap_or_else(|_| player.get_state());
            if let Some(ref item) = current_item {
                update_media_controls_for_item(&app, item, state.is_playing, state.current_time);
            }
            let track_id = current_item.as_ref().map(|i| i.id.clone());
            let _ = app.emit(
                "native-playback-state-changed",
                NativePlaybackStateChangedPayload {
                    is_playing: state.is_playing,
                    position_sec: state.current_time,
                    track_id: track_id.clone(),
                    error: None,
                },
            );
            spawn_background_playback_state_sync(
                &manager.is_active_device,
                &manager.active_config,
                queue_snapshot,
                track_id,
                state.is_playing,
                state.current_time,
                state.volume,
            );
            true
        }
        NativeMediaActionPlan::Stop => {
            manager.load_token.fetch_add(1, Ordering::SeqCst);
            let Some(audio_service) = app.try_state::<AudioService>() else {
                return false;
            };
            let player = audio_service.player();
            let state = player.stop().unwrap_or_else(|_| player.get_state());
            if let Some(ref item) = current_item {
                update_media_controls_for_item(&app, item, false, 0.0);
            }
            let track_id = current_item.as_ref().map(|i| i.id.clone());
            let _ = app.emit(
                "native-playback-state-changed",
                NativePlaybackStateChangedPayload {
                    is_playing: false,
                    position_sec: 0.0,
                    track_id: track_id.clone(),
                    error: None,
                },
            );
            spawn_background_playback_state_sync(
                &manager.is_active_device,
                &manager.active_config,
                queue_snapshot,
                track_id,
                false,
                0.0,
                state.volume,
            );
            true
        }
        NativeMediaActionPlan::Duck => {
            let Some(audio_service) = app.try_state::<AudioService>() else {
                return false;
            };
            let _ = audio_service.player().set_duck_factor(0.25);
            true
        }
        NativeMediaActionPlan::Unduck => {
            let Some(audio_service) = app.try_state::<AudioService>() else {
                return false;
            };
            let _ = audio_service.player().set_duck_factor(1.0);
            true
        }
        NativeMediaActionPlan::Seek(sec) => {
            manager.seek_seq.fetch_add(1, Ordering::SeqCst);
            let Some(audio_service) = app.try_state::<AudioService>() else {
                return false;
            };
            let player = audio_service.player();
            run_native_seek_with_error_reporting(&app, &player, current_item.as_ref(), sec, None);
            true
        }
    }
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_holad_app_MediaSessionPlugin_nativeOnMediaAction(
    mut env: jni::JNIEnv,
    _this: jni::objects::JObject,
    action: jni::objects::JString,
    seek_time_sec: jni::sys::jdouble,
) -> jni::sys::jboolean {
    let action_str: String = match env.get_string(&action) {
        Ok(s) => s.into(),
        Err(e) => {
            log::warn!("[ConnectWS] JNI nativeOnMediaAction failed to read action string: {}", e);
            return 0;
        }
    };
    let seek_opt = if seek_time_sec.is_finite() && seek_time_sec >= 0.0 {
        Some(seek_time_sec)
    } else {
        None
    };
    if handle_native_media_action(&action_str, seek_opt) {
        1
    } else {
        0
    }
}

#[cfg(target_os = "android")]
const AUDIO_DEVICE_CHANGE_DEBOUNCE_MS: u64 = 300;
#[cfg(target_os = "android")]
static LAST_AUDIO_DEVICE_CHANGE_MS: AtomicU64 = AtomicU64::new(0);

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_holad_app_MediaSessionPlugin_nativeOnAudioDeviceChanged(
    mut env: jni::JNIEnv,
    _this: jni::objects::JObject,
    reason: jni::objects::JString,
) {
    let now_ms = current_epoch_ms();
    let prev_ms = LAST_AUDIO_DEVICE_CHANGE_MS.load(Ordering::Acquire);
    if now_ms.saturating_sub(prev_ms) < AUDIO_DEVICE_CHANGE_DEBOUNCE_MS {
        return;
    }
    if LAST_AUDIO_DEVICE_CHANGE_MS
        .compare_exchange(prev_ms, now_ms, Ordering::SeqCst, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    let reason_str: String = env
        .get_string(&reason)
        .map(|s| s.into())
        .unwrap_or_else(|_| "unknown".to_string());

    let Some(app) = GLOBAL_APP_HANDLE.get().cloned() else {
        return;
    };

    log::info!(
        "[ConnectWS] JNI nativeOnAudioDeviceChanged (reason={}); scheduling device recovery",
        reason_str
    );
    crate::session_log::info(
        "AudioDevice",
        format!("nativeOnAudioDeviceChanged reason={}", reason_str),
    );
    let _ = std::thread::Builder::new()
        .name("holad-audio-device-change".to_string())
        .spawn(move || {
            if let Some(audio_service) = app.try_state::<AudioService>() {
                audio_service.on_default_device_changed();
            }
        });
}

fn extract_command_type(data: &serde_json::Value) -> Option<String> {
    data.get("type")
        .or_else(|| data.get("action"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
}

fn extract_f64_param(data: &serde_json::Value, keys: &[&str]) -> Option<f64> {
    for key in keys {
        if let Some(val) = data.get(*key).and_then(|v| v.as_f64()) {
            return Some(val);
        }
        if let Some(val) = data
            .get("payload")
            .and_then(|p| p.get(*key))
            .and_then(|v| v.as_f64())
        {
            return Some(val);
        }
    }
    None
}

fn extract_seek_seconds(data: &serde_json::Value) -> Option<f64> {
    extract_f64_param(data, &["position", "time", "seekTime", "positionSec"])
        .or_else(|| data.get("payload").and_then(|p| p.as_f64()).map(|ms| ms / 1000.0))
}

fn should_execute_remote_command(is_active_device: bool, data: &serde_json::Value) -> bool {
    if !is_active_device {
        return false;
    }
    matches!(
        extract_command_type(data).as_deref(),
        Some("play" | "pause" | "toggle" | "toggleplay" | "seek" | "volume" | "setvolume" | "next" | "prev" | "previous")
    )
}

fn execute_remote_command(
    app: &AppHandle,
    queue_arc: &Arc<Mutex<NativeQueueState>>,
    is_active_device: &Arc<AtomicBool>,
    active_config: &Arc<Mutex<Option<ConnectWsConfig>>>,
    data: &serde_json::Value,
) -> bool {
    if !should_execute_remote_command(is_active_device.load(Ordering::Acquire), data) {
        return false;
    }
    let Some(cmd) = extract_command_type(data) else {
        return false;
    };
    let seek_info = if cmd == "seek" {
        extract_seek_seconds(data)
            .map(|p| format!(" pos={:.2}s", p))
            .unwrap_or_default()
    } else {
        String::new()
    };
    let vol_info = if matches!(cmd.as_str(), "volume" | "setvolume") {
        extract_f64_param(data, &["volume", "level"])
            .map(|v| format!(" vol={:.2}", v))
            .unwrap_or_default()
    } else {
        String::new()
    };
    crate::session_log::info(
        "ConnectWS",
        format!("remoteCommand cmd={}{}{}", cmd, seek_info, vol_info),
    );

    let (current_item, queue_snapshot) = {
        let Ok(guard) = queue_arc.lock() else {
            return false;
        };
        let item = if guard.current_index >= 0 {
            guard.items.get(guard.current_index as usize).cloned()
        } else {
            None
        };
        (item, guard.clone())
    };

    let notify_after = |app_h: &AppHandle,
                        item: &Option<NativeQueueItem>,
                        is_active: &Arc<AtomicBool>,
                        active_cfg: &Arc<Mutex<Option<ConnectWsConfig>>>,
                        q_snap: NativeQueueState,
                        state: &crate::audio::player::AudioState,
                        error: Option<String>| {
        if let Some(ref it) = item {
            update_media_controls_for_item(app_h, it, state.is_playing, state.current_time);
        }
        let track_id = item.as_ref().map(|i| i.id.clone());
        let _ = app_h.emit(
            "native-playback-state-changed",
            NativePlaybackStateChangedPayload {
                is_playing: state.is_playing,
                position_sec: state.current_time,
                track_id: track_id.clone(),
                error,
            },
        );
        spawn_background_playback_state_sync(
            is_active,
            active_cfg,
            q_snap,
            track_id,
            state.is_playing,
            state.current_time,
            state.volume,
        );
    };

    match cmd.as_str() {
        "play" => {
            if let Some(audio_service) = app.try_state::<AudioService>() {
                audio_service.start_ticker_if_needed(app.clone());
                let player = audio_service.player();
                let app_c = app.clone();
                let is_active_c = Arc::clone(is_active_device);
                let active_cfg_c = Arc::clone(active_config);
                std::thread::spawn(move || {
                    match player.play() {
                        Ok(state) => {
                            notify_after(&app_c, &current_item, &is_active_c, &active_cfg_c, queue_snapshot, &state, None);
                        }
                        Err(e) => {
                            let state = player.get_state();
                            notify_after(&app_c, &current_item, &is_active_c, &active_cfg_c, queue_snapshot, &state, Some(e));
                        }
                    }
                });
            }
            true
        }
        "pause" => {
            cancel_pending_native_loads(app);
            if let Some(audio_service) = app.try_state::<AudioService>() {
                let player = audio_service.player();
                let app_c = app.clone();
                let is_active_c = Arc::clone(is_active_device);
                let active_cfg_c = Arc::clone(active_config);
                std::thread::spawn(move || {
                    let state = player.pause().unwrap_or_else(|_| player.get_state());
                    notify_after(&app_c, &current_item, &is_active_c, &active_cfg_c, queue_snapshot, &state, None);
                });
            }
            true
        }
        "toggle" | "toggleplay" => {
            if let Some(audio_service) = app.try_state::<AudioService>() {
                audio_service.start_ticker_if_needed(app.clone());
                let player = audio_service.player();
                let app_c = app.clone();
                let is_active_c = Arc::clone(is_active_device);
                let active_cfg_c = Arc::clone(active_config);
                std::thread::spawn(move || {
                    let cur = player.get_state();
                    let (state, err) = if cur.is_playing {
                        (player.pause().unwrap_or_else(|_| player.get_state()), None)
                    } else {
                        match player.play() {
                            Ok(st) => (st, None),
                            Err(e) => (player.get_state(), Some(e)),
                        }
                    };
                    notify_after(&app_c, &current_item, &is_active_c, &active_cfg_c, queue_snapshot, &state, err);
                });
            }
            true
        }
        "seek" => {
            if let Some(pos) = extract_seek_seconds(data) {
                if pos.is_finite() && pos >= 0.0 {
                    if let (Some(audio_service), Some(manager)) = (
                        app.try_state::<AudioService>(),
                        app.try_state::<ConnectWsManager>(),
                    ) {
                        let seek_seq = Arc::clone(&manager.seek_seq);
                        let my_seq = seek_seq.fetch_add(1, Ordering::SeqCst) + 1;
                        let player = audio_service.player();
                        let app_c = app.clone();
                        let is_active_c = Arc::clone(is_active_device);
                        let active_cfg_c = Arc::clone(active_config);
                        std::thread::spawn(move || {
                            if should_abort_seek(&seek_seq, my_seq) {
                                return;
                            }
                            run_native_seek_with_error_reporting(
                                &app_c,
                                &player,
                                current_item.as_ref(),
                                pos,
                                Some((&is_active_c, &active_cfg_c, queue_snapshot)),
                            );
                        });
                    }
                }
            }
            true
        }
        "volume" | "setvolume" => {
            if let Some(vol) = extract_f64_param(data, &["volume", "level"]) {
                if vol.is_finite() {
                    let linear = (vol as f32).clamp(0.0, 1.0);
                    let mult = app
                        .try_state::<ConnectWsManager>()
                        .and_then(|m| m.transition_settings.lock().ok().map(|s| s.volume_multiplier))
                        .unwrap_or(1.0);
                    let clamped = (linear.powi(2) * mult).clamp(0.0, 3.0);
                    if let Some(audio_service) = app.try_state::<AudioService>() {
                        let player = audio_service.player();
                        let app_c = app.clone();
                        let is_active_c = Arc::clone(is_active_device);
                        let active_cfg_c = Arc::clone(active_config);
                        std::thread::spawn(move || {
                            let state = player.set_volume(clamped).unwrap_or_else(|_| player.get_state());
                            notify_after(&app_c, &current_item, &is_active_c, &active_cfg_c, queue_snapshot, &state, None);
                        });
                    }
                }
            }
            true
        }
        "next" => {
            let next_idx = {
                let Ok(guard) = queue_arc.lock() else {
                    return true;
                };
                compute_next_available_index(
                    &guard.items,
                    guard.current_index,
                    &guard.repeat_mode,
                    true,
                )
            };
            if let Some(idx) = next_idx {
                if let Some(manager) = app.try_state::<ConnectWsManager>() {
                    load_queue_index_async(
                        app.clone(),
                        Arc::clone(queue_arc),
                        Arc::clone(is_active_device),
                        Arc::clone(active_config),
                        Arc::clone(&manager.load_token),
                        idx,
                    );
                }
            }
            true
        }
        "prev" | "previous" => {
            let prev_idx = {
                let Ok(guard) = queue_arc.lock() else {
                    return true;
                };
                compute_prev_available_index(&guard.items, guard.current_index, &guard.repeat_mode)
            };
            if let Some(idx) = prev_idx {
                if let Some(manager) = app.try_state::<ConnectWsManager>() {
                    load_queue_index_async(
                        app.clone(),
                        Arc::clone(queue_arc),
                        Arc::clone(is_active_device),
                        Arc::clone(active_config),
                        Arc::clone(&manager.load_token),
                        idx,
                    );
                }
            }
            true
        }
        _ => false,
    }
}

fn update_active_device_from_data(
    data: &serde_json::Value,
    device_id: &str,
    is_active_device: &AtomicBool,
) {
    if let Some(val) = data.get("activeDeviceId") {
        let next_active = if val.is_null() {
            Some(false)
        } else {
            val.as_str().map(|s| s == device_id)
        };
        if let Some(active) = next_active {
            let prev = is_active_device.swap(active, Ordering::SeqCst);
            if prev != active {
                crate::session_log::debug(
                    "ConnectWS",
                    format!(
                        "activeDeviceId changed: {} -> {} (raw={})",
                        prev,
                        active,
                        val.as_str().unwrap_or("null")
                    ),
                );
            }
        }
    }
}

fn handle_incoming_text(
    app: &AppHandle,
    config: &ConnectWsConfig,
    queue_arc: &Arc<Mutex<NativeQueueState>>,
    is_active_device: &Arc<AtomicBool>,
    active_config: &Arc<Mutex<Option<ConnectWsConfig>>>,
    text: &str,
) -> bool {
    let Ok(envelope) = serde_json::from_str::<WsEnvelope>(text) else {
        return true;
    };

    crate::session_log::debug("ConnectWS", format!("rx event={}", envelope.event));

    match envelope.event.as_str() {
        "holad_devices" => {
            update_active_device_from_data(&envelope.data, &config.device_id, is_active_device);
            let _ = app.emit("connect-ws:devices", &envelope.data);
        }
        "holad_syncState" => {
            update_active_device_from_data(&envelope.data, &config.device_id, is_active_device);
            let _ = app.emit("connect-ws:sync-state", &envelope.data);
        }
        "holad_remoteCommand" => {
            let native_handled = execute_remote_command(
                app,
                queue_arc,
                is_active_device,
                active_config,
                &envelope.data,
            );
            if native_handled {
                let mut payload = envelope.data.clone();
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("nativeHandled".to_string(), serde_json::Value::Bool(true));
                }
                let _ = app.emit("connect-ws:remote-command", &payload);
            } else {
                let _ = app.emit("connect-ws:remote-command", &envelope.data);
            }
        }
        "holad_authError" => {
            crate::session_log::error("ConnectWS", "holad_authError received from server");
            let _ = app.emit("connect-ws:auth-error", &envelope.data);
            return false;
        }
        "holad_pong" | "pong" => {
            let _ = app.emit("connect-ws:pong", &envelope.data);
        }
        _ => {
            let _ = app.emit(
                "connect-ws:event",
                serde_json::json!({
                    "event": envelope.event,
                    "data": envelope.data,
                }),
            );
        }
    }
    true
}

fn sleep_interruptible(total_ms: u64, stop_flag: &AtomicBool, generation: &AtomicU64, my_gen: u64) -> bool {
    let mut remaining = total_ms;
    while remaining > 0 {
        if stop_flag.load(Ordering::Acquire) || generation.load(Ordering::Acquire) != my_gen {
            return false;
        }
        let step = remaining.min(200);
        std::thread::sleep(Duration::from_millis(step));
        remaining = remaining.saturating_sub(step);
    }
    !stop_flag.load(Ordering::Acquire) && generation.load(Ordering::Acquire) == my_gen
}

fn run_ws_worker(
    app: AppHandle,
    config: ConnectWsConfig,
    stop_flag: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    my_gen: u64,
    outgoing_rx: mpsc::Receiver<String>,
    queue_arc: Arc<Mutex<NativeQueueState>>,
    is_active_device: Arc<AtomicBool>,
    active_config: Arc<Mutex<Option<ConnectWsConfig>>>,
) {
    let mut attempt: u32 = 0;

    while !stop_flag.load(Ordering::Acquire) && generation.load(Ordering::Acquire) == my_gen {
        let status_label = if attempt == 0 { "connecting" } else { "reconnecting" };
        crate::session_log::info(
            "ConnectWS",
            format!("WS {} attempt={} gen={}", status_label, attempt, my_gen),
        );
        let _ = app.emit(
            "connect-ws:status",
            serde_json::json!({
                "status": status_label,
                "attempt": attempt,
                "roomId": config.room_id,
                "deviceId": config.device_id,
                "generation": my_gen,
            }),
        );

        let mut last_error: Option<String> = None;
        match tungstenite::connect(config.ws_url.as_str()) {
            Ok((mut socket, _resp)) => {
                configure_socket_timeout(&socket);
                attempt = 0;

                if let Ok(join_msg) = build_join_room_message(&config) {
                    if let Err(e) = socket.send(Message::Text(join_msg.into())) {
                        log::warn!("[ConnectWS] Failed to send holad_joinRoom: {}", e);
                        crate::session_log::warn("ConnectWS", format!("joinRoom send failed: {}", e));
                        let _ = socket.close(None);
                        continue;
                    }
                    crate::session_log::info("ConnectWS", format!("WS connected, joinRoom sent (room={})", config.room_id));
                }

                let _ = app.emit(
                    "connect-ws:status",
                    serde_json::json!({
                        "status": "connected",
                        "roomId": config.room_id,
                        "deviceId": config.device_id,
                        "generation": my_gen,
                    }),
                );
                #[cfg(target_os = "android")]
                set_android_connect_active(true);

                let mut last_ping = Instant::now();
                let mut last_pong = Instant::now();
                let mut last_playback_sync = Instant::now();
                let mut auth_failed = false;
                let sync_in_flight = Arc::new(AtomicBool::new(false));

                loop {
                    if stop_flag.load(Ordering::Acquire) || generation.load(Ordering::Acquire) != my_gen {
                        let _ = socket.close(None);
                        break;
                    }

                    if last_pong.elapsed() > Duration::from_secs(45) {
                        log::warn!("[ConnectWS] Pong timeout (>45s without response), reconnecting");
                        crate::session_log::warn("ConnectWS", "pong timeout (>45s), reconnecting");
                        let _ = socket.close(None);
                        break;
                    }

                    // Drain outgoing messages
                    let mut send_failed = false;
                    while let Ok(msg) = outgoing_rx.try_recv() {
                        if let Err(e) = socket.send(Message::Text(msg.into())) {
                            log::warn!("[ConnectWS] Outgoing send error: {}", e);
                            send_failed = true;
                            break;
                        }
                    }
                    if send_failed {
                        let _ = socket.close(None);
                        break;
                    }

                    // Periodic Ping every 20s
                    if last_ping.elapsed() >= Duration::from_secs(PING_INTERVAL_SECS) {
                        last_ping = Instant::now();
                        if let Err(e) = socket.send(Message::Ping(Vec::new().into())) {
                            log::warn!("[ConnectWS] Ping send error: {}", e);
                            break;
                        }
                    }

                    // Periodic POST /api/playback-state every 15s when active & playing
                    if last_playback_sync.elapsed() >= Duration::from_secs(PLAYBACK_STATE_SYNC_INTERVAL_SECS) {
                        last_playback_sync = Instant::now();
                        if is_active_device.load(Ordering::Acquire) && config.holad_server_url.is_some() {
                            if let Some(audio_service) = app.try_state::<AudioService>() {
                                let state = audio_service.player().get_state();
                                if state.is_playing {
                                    if let Ok(q_guard) = queue_arc.lock() {
                                        if !q_guard.is_jam_follower
                                            && !q_guard.items.is_empty()
                                            && q_guard.current_index >= 0
                                        {
                                            let track_id = q_guard
                                                .items
                                                .get(q_guard.current_index as usize)
                                                .map(|i| i.id.clone());
                                            if track_id.is_some()
                                                && sync_in_flight
                                                    .compare_exchange(
                                                        false,
                                                        true,
                                                        Ordering::SeqCst,
                                                        Ordering::SeqCst,
                                                    )
                                                    .is_ok()
                                            {
                                                let q_clone = q_guard.clone();
                                                drop(q_guard);
                                                let cfg_clone = config.clone();
                                                let in_flight_flag = Arc::clone(&sync_in_flight);
                                                let spawned = std::thread::Builder::new()
                                                    .name("holad-ws-playback-sync".to_string())
                                                    .spawn(move || {
                                                        struct ResetOnDrop(Arc<AtomicBool>);
                                                        impl Drop for ResetOnDrop {
                                                            fn drop(&mut self) {
                                                                self.0.store(false, Ordering::SeqCst);
                                                            }
                                                        }
                                                        let _guard = ResetOnDrop(in_flight_flag);
                                                        post_playback_state_sync(
                                                            &cfg_clone,
                                                            &q_clone,
                                                            track_id.as_deref(),
                                                            state.is_playing,
                                                            state.current_time,
                                                            state.volume,
                                                        );
                                                    });
                                                if spawned.is_err() {
                                                    sync_in_flight.store(false, Ordering::SeqCst);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    match socket.read() {
                        Ok(Message::Text(text)) => {
                            last_pong = Instant::now();
                            let should_continue = handle_incoming_text(
                                &app,
                                &config,
                                &queue_arc,
                                &is_active_device,
                                &active_config,
                                text.as_ref(),
                            );
                            if !should_continue {
                                auth_failed = true;
                                stop_flag.store(true, Ordering::SeqCst);
                                let _ = socket.close(None);
                                break;
                            }
                        }
                        Ok(Message::Pong(_)) => {
                            last_pong = Instant::now();
                            let _ = app.emit("connect-ws:pong", serde_json::json!({ "source": "ws" }));
                        }
                        Ok(Message::Close(_)) => {
                            log::info!("[ConnectWS] Server closed connection");
                            crate::session_log::info("ConnectWS", "server closed WS connection");
                            break;
                        }
                        Ok(Message::Ping(payload)) => {
                            last_pong = Instant::now();
                            let _ = socket.send(Message::Pong(payload));
                        }
                        Ok(_) => {
                            last_pong = Instant::now();
                        }
                        Err(e) if is_would_block_or_timeout(&e) => {}
                        Err(e) => {
                            log::warn!("[ConnectWS] Read error: {}", e);
                            crate::session_log::warn("ConnectWS", format!("WS read error: {}", e));
                            break;
                        }
                    }
                }

                if auth_failed {
                    #[cfg(target_os = "android")]
                    set_android_connect_active(false);
                    break;
                }
            }
            Err(e) => {
                let err_str = e.to_string();
                log::warn!("[ConnectWS] Connection failed (attempt {}): {}", attempt, err_str);
                crate::session_log::warn(
                    "ConnectWS",
                    format!("WS connect failed (attempt {}): {}", attempt, err_str),
                );
                last_error = Some(err_str);
            }
        }

        if stop_flag.load(Ordering::Acquire) || generation.load(Ordering::Acquire) != my_gen {
            break;
        }

        let delay_ms = compute_reconnect_delay_ms(attempt);
        attempt = attempt.saturating_add(1);
        crate::session_log::info(
            "ConnectWS",
            format!("WS reconnecting attempt={} delay={}ms", attempt, delay_ms),
        );
        let _ = app.emit(
            "connect-ws:status",
            serde_json::json!({
                "status": "reconnecting",
                "attempt": attempt,
                "delayMs": delay_ms,
                "error": last_error,
                "roomId": config.room_id,
                "deviceId": config.device_id,
                "generation": my_gen,
            }),
        );

        if !sleep_interruptible(delay_ms, &stop_flag, &generation, my_gen) {
            break;
        }
    }

    #[cfg(target_os = "android")]
    set_android_connect_active(false);
    let _ = app.emit(
        "connect-ws:status",
        serde_json::json!({
            "status": "disconnected",
            "roomId": config.room_id,
            "deviceId": config.device_id,
            "generation": my_gen,
        }),
    );
}

#[tauri::command]
pub fn connect_ws_connect(
    app: AppHandle,
    manager: State<'_, ConnectWsManager>,
    mut config: ConnectWsConfig,
) -> Result<(), String> {
    config.ws_url = validate_ws_url(&config.ws_url)?;
    if let Some(ref server_url) = config.holad_server_url {
        let trimmed = server_url.trim();
        if trimmed.is_empty() {
            config.holad_server_url = None;
        } else {
            config.holad_server_url = Some(validate_http_url(trimmed)?);
        }
    }

    manager.stop_current_worker();

    let my_gen = manager.generation.load(Ordering::SeqCst);
    let stop_flag = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::channel::<String>();

    if let Ok(mut cfg_guard) = manager.active_config.lock() {
        *cfg_guard = Some(config.clone());
    }

    {
        let mut guard = manager
            .worker
            .lock()
            .map_err(|_| "Failed to lock ConnectWsManager".to_string())?;
        *guard = Some(WorkerHandle {
            stop_flag: Arc::clone(&stop_flag),
            outgoing_tx: tx,
        });
    }

    let gen_arc = Arc::clone(&manager.generation);
    let queue_arc = Arc::clone(&manager.queue);
    let is_active_device = Arc::clone(&manager.is_active_device);
    let active_config = Arc::clone(&manager.active_config);

    std::thread::Builder::new()
        .name("holad-connect-ws".to_string())
        .spawn(move || {
            run_ws_worker(
                app,
                config,
                stop_flag,
                gen_arc,
                my_gen,
                rx,
                queue_arc,
                is_active_device,
                active_config,
            );
        })
        .map_err(|e| format!("Failed to spawn ConnectWS worker: {}", e))?;

    Ok(())
}

#[tauri::command]
pub fn connect_ws_send(
    manager: State<'_, ConnectWsManager>,
    event: String,
    data: serde_json::Value,
) -> Result<(), String> {
    if event.trim().is_empty() {
        return Err("Event name cannot be empty".to_string());
    }
    manager.send_json_event(event.trim(), data)
}

#[tauri::command]
pub fn connect_ws_disconnect(
    app: AppHandle,
    manager: State<'_, ConnectWsManager>,
) -> Result<(), String> {
    manager.stop_current_worker();
    #[cfg(target_os = "android")]
    set_android_connect_active(false);
    let generation = manager.generation.load(Ordering::SeqCst);
    let _ = app.emit(
        "connect-ws:status",
        serde_json::json!({
            "status": "disconnected",
            "generation": generation,
        }),
    );
    Ok(())
}

pub fn apply_native_queue_sync(
    guard: &mut NativeQueueState,
    items: Vec<NativeQueueItem>,
    current_index: i64,
    repeat_mode: String,
    is_shuffle: bool,
    is_jam_follower: Option<bool>,
    is_speaker_dj: Option<bool>,
    revision: Option<u64>,
    force: Option<bool>,
    is_explicitly_passive: Option<bool>,
) -> bool {
    let is_force = force.unwrap_or(false);
    let mut preserve_index = false;

    if let Some(rev) = revision {
        if !is_force && rev < guard.last_client_revision {
            crate::session_log::debug(
                "ConnectWS",
                format!(
                    "audio_sync_native_queue ignored rev={} < last={}",
                    rev, guard.last_client_revision
                ),
            );
            return false;
        }
        if !is_force && rev == guard.last_client_revision && guard.native_advanced_since_rev {
            preserve_index = true;
            crate::session_log::debug(
                "ConnectWS",
                format!(
                    "audio_sync_native_queue accepted (preserve_index) rev={} len={}",
                    rev,
                    items.len()
                ),
            );
        } else {
            guard.last_client_revision = rev.max(guard.last_client_revision);
            guard.native_advanced_since_rev = false;
            crate::session_log::debug(
                "ConnectWS",
                format!(
                    "audio_sync_native_queue accepted rev={} force={} idx={} len={}",
                    rev,
                    is_force,
                    current_index,
                    items.len()
                ),
            );
        }
    } else if is_force {
        guard.native_advanced_since_rev = false;
        crate::session_log::debug(
            "ConnectWS",
            format!(
                "audio_sync_native_queue accepted (force, no rev) idx={} len={}",
                current_index,
                items.len()
            ),
        );
    }

    let items_len = items.len() as i64;
    guard.items = items;
    if !preserve_index {
        guard.current_index = current_index;
    } else if guard.current_index >= items_len {
        guard.current_index = (items_len - 1).max(-1);
    }
    guard.repeat_mode = normalize_repeat_mode(&repeat_mode);
    guard.is_shuffle = is_shuffle;
    guard.is_jam_follower = is_jam_follower.unwrap_or(false);
    if let Some(dj) = is_speaker_dj {
        guard.is_speaker_dj = dj;
    }
    if let Some(passive) = is_explicitly_passive {
        guard.is_explicitly_passive = passive;
    }
    true
}

#[tauri::command]
pub fn audio_sync_native_queue(
    manager: State<'_, ConnectWsManager>,
    items: Vec<NativeQueueItem>,
    current_index: i64,
    repeat_mode: String,
    is_shuffle: bool,
    is_jam_follower: Option<bool>,
    is_speaker_dj: Option<bool>,
    revision: Option<u64>,
    force: Option<bool>,
    is_explicitly_passive: Option<bool>,
) -> Result<(), String> {
    let mut guard = manager
        .queue
        .lock()
        .map_err(|_| "Failed to lock NativeQueueState".to_string())?;
    let _ = apply_native_queue_sync(
        &mut guard,
        items,
        current_index,
        repeat_mode,
        is_shuffle,
        is_jam_follower,
        is_speaker_dj,
        revision,
        force,
        is_explicitly_passive,
    );
    Ok(())
}

#[tauri::command]
pub fn audio_set_transition_settings(
    manager: State<'_, ConnectWsManager>,
    crossfade_enabled: bool,
    crossfade_duration_secs: f64,
    crossfade_curve: String,
    crossfade_tension_x: Option<f32>,
    crossfade_tension_y: Option<f32>,
    gapless_enabled: bool,
    preload_enabled: bool,
    preload_lookahead_secs: f64,
    network_preload_allowed: bool,
    volume_multiplier: f32,
) -> Result<(), String> {
    let mut guard = manager
        .transition_settings
        .lock()
        .map_err(|_| "Failed to lock NativeAudioTransitionSettings".to_string())?;
    guard.crossfade_enabled = crossfade_enabled;
    guard.crossfade_duration_secs = if crossfade_duration_secs.is_finite() {
        crossfade_duration_secs.max(0.1)
    } else {
        3.0
    };
    guard.crossfade_curve = crossfade_curve;
    guard.crossfade_tension_x = crossfade_tension_x;
    guard.crossfade_tension_y = crossfade_tension_y;
    guard.gapless_enabled = gapless_enabled;
    guard.preload_enabled = preload_enabled;
    guard.preload_lookahead_secs = if preload_lookahead_secs.is_finite() {
        preload_lookahead_secs.max(1.0)
    } else {
        15.0
    };
    guard.network_preload_allowed = network_preload_allowed;
    guard.volume_multiplier = if volume_multiplier.is_finite() {
        volume_multiplier.clamp(0.1, 3.0)
    } else {
        1.0
    };
    Ok(())
}

#[tauri::command]
pub fn audio_set_sleep_timer(
    manager: State<'_, ConnectWsManager>,
    mode: String,
    end_time_ms: Option<u64>,
) -> Result<(), String> {
    let mut guard = manager
        .sleep_timer
        .lock()
        .map_err(|_| "Failed to lock NativeSleepTimer".to_string())?;
    let normalized = normalize_sleep_timer_mode(&mode);
    guard.end_time_ms = if normalized == "time" {
        end_time_ms
    } else {
        None
    };
    guard.mode = normalized;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_ws_url_accepts_ws_and_wss() {
        assert_eq!(
            validate_ws_url("ws://localhost:3001/ws").unwrap(),
            "ws://localhost:3001/ws"
        );
        assert_eq!(
            validate_ws_url("  wss://music.example.com/connect  ").unwrap(),
            "wss://music.example.com/connect"
        );
    }

    #[test]
    fn test_validate_ws_url_rejects_invalid_schemes() {
        assert!(validate_ws_url("").is_err());
        assert!(validate_ws_url("http://localhost:3001").is_err());
        assert!(validate_ws_url("https://example.com").is_err());
        assert!(validate_ws_url("file:///etc/passwd").is_err());
        assert!(validate_ws_url("ws://").is_err());
        assert!(validate_ws_url("wss:///path").is_err());
    }

    #[test]
    fn test_compute_reconnect_delay_ms_backoff_and_cap() {
        assert_eq!(compute_reconnect_delay_ms(0), 1000);
        assert_eq!(compute_reconnect_delay_ms(1), 2000);
        assert_eq!(compute_reconnect_delay_ms(2), 4000);
        assert_eq!(compute_reconnect_delay_ms(3), 8000);
        assert_eq!(compute_reconnect_delay_ms(4), 16000);
        assert_eq!(compute_reconnect_delay_ms(5), 30000);
        assert_eq!(compute_reconnect_delay_ms(10), 30000);
        assert_eq!(compute_reconnect_delay_ms(99), 30000);
    }

    #[test]
    fn test_native_queue_next_prev_repeat_logic() {
        // Empty queue
        assert_eq!(compute_next_index(0, 0, "off", false, false), None);
        assert_eq!(compute_prev_index(0, 0, "off"), None);

        // Repeat off
        assert_eq!(compute_next_index(3, 0, "off", false, false), Some(1));
        assert_eq!(compute_next_index(3, 2, "off", false, false), None);
        assert_eq!(compute_prev_index(3, 0, "off"), Some(0));
        assert_eq!(compute_prev_index(3, 2, "off"), Some(1));

        // Repeat all
        assert_eq!(compute_next_index(3, 2, "all", false, false), Some(0));
        assert_eq!(compute_prev_index(3, 0, "all"), Some(2));

        // Repeat one: auto-advance repeats current, manual next advances
        assert_eq!(compute_next_index(3, 1, "one", false, false), Some(1));
        assert_eq!(compute_next_index(3, 1, "one", false, true), Some(2));
        assert_eq!(compute_next_index(3, 2, "one", false, true), None);

        // Shuffle flag no longer re-shuffles randomly; advances sequentially
        assert_eq!(compute_next_index(4, 2, "off", true, true), Some(3));
        assert_eq!(compute_next_index(4, 3, "all", true, false), Some(0));
        assert_eq!(compute_next_index(4, 3, "off", true, false), None);
    }

    #[test]
    fn test_compute_next_prev_available_skips_unavailable() {
        let mk = |id: &str, unavail: bool| NativeQueueItem {
            id: id.to_string(),
            title: id.to_string(),
            artist: "A".to_string(),
            album: "B".to_string(),
            duration: 180.0,
            stream_url: format!("https://example.com/{}.mp3", id),
            cover_url: None,
            is_unavailable: unavail,
        };
        let items = vec![
            mk("0", false),
            mk("1", true),
            mk("2", true),
            mk("3", false),
        ];
        assert_eq!(compute_next_available_index(&items, 0, "off", false), Some(3));
        assert_eq!(compute_prev_available_index(&items, 3, "off"), Some(0));
        assert_eq!(compute_next_available_index(&items, 3, "all", false), Some(0));
        assert_eq!(compute_next_available_index(&items, 3, "off", false), None);

        let all_unavail = vec![mk("0", true), mk("1", true)];
        assert_eq!(compute_next_available_index(&all_unavail, 0, "all", true), None);
        assert_eq!(compute_prev_available_index(&all_unavail, 1, "all"), None);
    }

    #[test]
    fn test_queue_revision_and_force_rollback_protection() {
        let mk = |id: &str| NativeQueueItem {
            id: id.to_string(),
            title: id.to_string(),
            artist: "A".to_string(),
            album: "B".to_string(),
            duration: 180.0,
            stream_url: format!("https://example.com/{}.mp3", id),
            cover_url: None,
            is_unavailable: false,
        };
        let mut q = NativeQueueState::default();
        let items = vec![mk("0"), mk("1"), mk("2")];

        // Initial sync at rev 5, index 0
        assert!(apply_native_queue_sync(
            &mut q,
            items.clone(),
            0,
            "off".to_string(),
            false,
            Some(false),
            Some(false),
            Some(5),
            Some(false),
            Some(false),
        ));
        assert_eq!(q.current_index, 0);
        assert_eq!(q.last_client_revision, 5);

        // Stale delayed sync with rev 4 is ignored
        assert!(!apply_native_queue_sync(
            &mut q,
            items.clone(),
            2,
            "off".to_string(),
            false,
            Some(false),
            Some(false),
            Some(4),
            Some(false),
            Some(false),
        ));
        assert_eq!(q.current_index, 0);
        assert_eq!(q.last_client_revision, 5);

        // Rust advances natively to index 1
        q.current_index = 1;
        q.native_advanced_since_rev = true;

        // Non-force sync with same rev 5 must NOT roll back current_index to 0
        assert!(apply_native_queue_sync(
            &mut q,
            items.clone(),
            0,
            "all".to_string(),
            true,
            Some(false),
            Some(false),
            Some(5),
            Some(false),
            Some(false),
        ));
        assert_eq!(q.current_index, 1);
        assert_eq!(q.repeat_mode, "all");
        assert!(q.is_shuffle);

        // Force sync overrides current_index even with older/same rev
        assert!(apply_native_queue_sync(
            &mut q,
            items,
            2,
            "off".to_string(),
            false,
            Some(false),
            Some(false),
            Some(5),
            Some(true),
            Some(false),
        ));
        assert_eq!(q.current_index, 2);
        assert!(!q.native_advanced_since_rev);
    }

    #[test]
    fn test_premature_eof_guard_and_retry_delays() {
        assert!(is_premature_eof(180.0, 45.0));
        assert!(!is_premature_eof(180.0, 178.0));
        assert!(!is_premature_eof(180.0, 180.0));
        assert!(!is_premature_eof(2.5, 0.5)); // Too short to guard
        assert!(!is_premature_eof(0.0, 0.0));

        assert_eq!(next_stream_retry_delay_ms(0), Some(1500));
        assert_eq!(next_stream_retry_delay_ms(1), Some(3000));
        assert_eq!(next_stream_retry_delay_ms(2), Some(6000));
        assert_eq!(next_stream_retry_delay_ms(3), Some(12000));
        assert_eq!(next_stream_retry_delay_ms(4), None);
    }

    #[test]
    fn test_json_envelope_serialization_and_redacted_debug() {
        let cfg = ConnectWsConfig {
            ws_url: "wss://example.com/ws".to_string(),
            room_id: "alice".to_string(),
            device_id: "dev-1".to_string(),
            device_name: "Pixel".to_string(),
            auth: ConnectAuth {
                user: "alice".to_string(),
                salt: "super-secret-salt".to_string(),
                token: "super-secret-token".to_string(),
                url: "https://subsonic.example.com".to_string(),
            },
            demo_session_id: None,
            holad_server_url: Some("https://example.com".to_string()),
        };

        let dbg = format!("{:?}", cfg);
        assert!(!dbg.contains("super-secret-salt"));
        assert!(!dbg.contains("super-secret-token"));
        assert!(dbg.contains("[REDACTED]"));

        let join_str = build_join_room_message(&cfg).unwrap();
        let parsed: WsEnvelope = serde_json::from_str(&join_str).unwrap();
        assert_eq!(parsed.event, "holad_joinRoom");
        assert_eq!(parsed.data["roomId"], "alice");
        assert_eq!(parsed.data["deviceId"], "dev-1");
        assert_eq!(parsed.data["auth"]["token"], "super-secret-token");

        let cmd_json = r#"{"event":"holad_remoteCommand","data":{"type":"seek","position":42.5}}"#;
        let cmd_env: WsEnvelope = serde_json::from_str(cmd_json).unwrap();
        assert_eq!(extract_command_type(&cmd_env.data).as_deref(), Some("seek"));
        assert_eq!(
            extract_f64_param(&cmd_env.data, &["position", "time"]),
            Some(42.5)
        );
    }

    #[test]
    fn test_active_device_null_clears_flag_and_remote_command_gating() {
        let is_active = AtomicBool::new(false);
        update_active_device_from_data(
            &serde_json::json!({ "activeDeviceId": "dev-1" }),
            "dev-1",
            &is_active,
        );
        assert!(is_active.load(Ordering::SeqCst));

        update_active_device_from_data(
            &serde_json::json!({ "activeDeviceId": serde_json::Value::Null }),
            "dev-1",
            &is_active,
        );
        assert!(!is_active.load(Ordering::SeqCst));

        let cmd = serde_json::json!({ "type": "togglePlay" });
        assert!(!should_execute_remote_command(false, &cmd));
        assert!(should_execute_remote_command(true, &cmd));
    }

    #[test]
    fn test_toggle_play_and_seek_ms_to_sec() {
        let toggle_cmd = serde_json::json!({ "type": "togglePlay" });
        assert_eq!(
            extract_command_type(&toggle_cmd).as_deref(),
            Some("toggleplay")
        );
        assert!(should_execute_remote_command(true, &toggle_cmd));

        let seek_ms = serde_json::json!({ "type": "seek", "payload": 42500 });
        assert_eq!(extract_seek_seconds(&seek_ms), Some(42.5));

        let seek_sec = serde_json::json!({ "type": "seek", "position": 12.5 });
        assert_eq!(extract_seek_seconds(&seek_sec), Some(12.5));
    }

    #[test]
    fn test_jam_follower_and_active_device_gate_native_track_ended() {
        let item = NativeQueueItem {
            id: "1".to_string(),
            title: "Song".to_string(),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            duration: 180.0,
            stream_url: "https://example.com/1.mp3".to_string(),
            cover_url: None,
            is_unavailable: false,
        };
        let mut queue = NativeQueueState {
            items: vec![item.clone(), item],
            current_index: 0,
            repeat_mode: "off".to_string(),
            is_shuffle: false,
            is_jam_follower: false,
            is_speaker_dj: false,
            is_explicitly_passive: false,
            last_client_revision: 0,
            native_advanced_since_rev: false,
        };

        // Standalone offline (is_active_device=false, is_explicitly_passive=false) STILL auto-advances
        assert_eq!(decide_native_track_ended_next_index(false, &queue), Some(1));
        assert_eq!(decide_native_track_ended_next_index(true, &queue), Some(1));

        queue.is_explicitly_passive = true;
        assert_eq!(decide_native_track_ended_next_index(true, &queue), None);
        queue.is_explicitly_passive = false;

        queue.is_speaker_dj = true;
        assert_eq!(decide_native_track_ended_next_index(true, &queue), None);
        queue.is_speaker_dj = false;

        queue.is_jam_follower = true;
        assert_eq!(decide_native_track_ended_next_index(true, &queue), None);
    }

    #[test]
    fn test_compute_next_index_returns_none_when_current_index_negative() {
        assert_eq!(compute_next_index(3, -1, "off", false, false), None);
        assert_eq!(compute_next_index(3, -1, "all", false, true), None);
        assert_eq!(compute_next_index(3, -1, "one", false, false), None);
        assert_eq!(compute_next_index(3, -5, "off", true, true), None);
    }

    #[test]
    fn test_plan_native_media_action_state_machine() {
        let item = NativeQueueItem {
            id: "1".to_string(),
            title: "Song".to_string(),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            duration: 180.0,
            stream_url: "https://example.com/1.mp3".to_string(),
            cover_url: None,
            is_unavailable: false,
        };
        let mut queue = NativeQueueState {
            items: Vec::new(),
            current_index: 0,
            repeat_mode: "off".to_string(),
            is_shuffle: false,
            is_jam_follower: false,
            is_speaker_dj: false,
            is_explicitly_passive: false,
            last_client_revision: 0,
            native_advanced_since_rev: false,
        };

        // Empty queue -> Unhandled
        assert_eq!(
            plan_native_media_action(&queue, "play", None),
            NativeMediaActionPlan::Unhandled
        );

        // Non-empty queue, negative index -> Unhandled
        queue.items = vec![item.clone(), item];
        queue.current_index = -1;
        assert_eq!(
            plan_native_media_action(&queue, "nexttrack", None),
            NativeMediaActionPlan::Unhandled
        );

        // Valid index, jam follower -> Unhandled
        queue.current_index = 0;
        queue.is_jam_follower = true;
        assert_eq!(
            plan_native_media_action(&queue, "pause", None),
            NativeMediaActionPlan::Unhandled
        );

        // Valid active queue
        queue.is_jam_follower = false;
        assert_eq!(
            plan_native_media_action(&queue, "nexttrack", None),
            NativeMediaActionPlan::LoadIndex(1)
        );
        assert_eq!(
            plan_native_media_action(&queue, "previoustrack", None),
            NativeMediaActionPlan::LoadIndex(0)
        );
        assert_eq!(
            plan_native_media_action(&queue, "play", None),
            NativeMediaActionPlan::Play
        );
        assert_eq!(
            plan_native_media_action(&queue, "pause", None),
            NativeMediaActionPlan::Pause
        );
        assert_eq!(
            plan_native_media_action(&queue, "stop", None),
            NativeMediaActionPlan::Stop
        );
        assert_eq!(
            plan_native_media_action(&queue, "duck", None),
            NativeMediaActionPlan::Duck
        );
        assert_eq!(
            plan_native_media_action(&queue, "unduck", None),
            NativeMediaActionPlan::Unduck
        );
        assert_eq!(
            plan_native_media_action(&queue, "seekto", Some(42.5)),
            NativeMediaActionPlan::Seek(42.5)
        );
        assert_eq!(
            plan_native_media_action(&queue, "seekto", Some(-1.0)),
            NativeMediaActionPlan::Unhandled
        );
        assert_eq!(
            plan_native_media_action(&queue, "seekto", None),
            NativeMediaActionPlan::Unhandled
        );
        assert_eq!(
            plan_native_media_action(&queue, "unknown", None),
            NativeMediaActionPlan::Unhandled
        );
    }

    #[test]
    fn test_setvolume_remote_command_accepted() {
        let cmd = serde_json::json!({ "type": "setVolume", "volume": 0.5 });
        assert_eq!(extract_command_type(&cmd).as_deref(), Some("setvolume"));
        assert!(!should_execute_remote_command(false, &cmd));
        assert!(should_execute_remote_command(true, &cmd));

        let vol_cmd = serde_json::json!({ "type": "volume", "level": 0.75 });
        assert!(should_execute_remote_command(true, &vol_cmd));
    }

    #[test]
    fn test_should_abort_native_load_token_and_generation() {
        let token = AtomicU64::new(5);
        assert!(!should_abort_native_load(&token, 5, Some(10), 10));
        assert!(!should_abort_native_load(&token, 5, None, 99));

        // Token changed -> abort
        token.store(6, Ordering::Release);
        assert!(should_abort_native_load(&token, 5, Some(10), 10));
        assert!(should_abort_native_load(&token, 5, None, 10));

        // Token matches, generation mismatch -> abort
        assert!(should_abort_native_load(&token, 6, Some(10), 11));
        assert!(!should_abort_native_load(&token, 6, Some(11), 11));
    }

    #[test]
    fn test_reset_retry_state_guard_clears_attempts() {
        let retry = Arc::new(Mutex::new(PrematureEofRetryState {
            track_url: "https://example.com/song.mp3".to_string(),
            attempts: 3,
            retry_pending: true,
        }));
        reset_retry_state_guard(&retry);
        let guard = retry.lock().unwrap();
        assert_eq!(guard.track_url, "");
        assert_eq!(guard.attempts, 0);
        assert!(!guard.retry_pending);
    }

    #[test]
    fn test_should_abort_seek_coalesces_stale_sequence() {
        let seq = AtomicU64::new(1);
        assert!(!should_abort_seek(&seq, 1));
        seq.store(2, Ordering::Release);
        assert!(should_abort_seek(&seq, 1));
        assert!(!should_abort_seek(&seq, 2));
    }

    #[test]
    fn test_native_seek_error_payload_preserves_error() {
        let item = NativeQueueItem {
            id: "track-42".to_string(),
            title: "Song".to_string(),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            duration: 180.0,
            stream_url: "https://example.com/42.mp3".to_string(),
            cover_url: None,
            is_unavailable: false,
        };
        let state = crate::audio::player::AudioState {
            status: crate::audio::player::PlaybackStatus::Playing,
            current_time: 63.25,
            duration: 180.0,
            volume: 1.0,
            is_playing: true,
            url: Some("https://example.com/42.mp3".to_string()),
            buffered_percent: 100.0,
            generation: 1,
            playback_rate: 1.0,
            loop_enabled: false,
            compressor_enabled: false,
            output_device_id: None,
        };
        let err_payload =
            build_native_seek_payload(Some(&item), &state, Some("seek decoder failed".to_string()));
        assert!(err_payload.is_playing);
        assert_eq!(err_payload.position_sec, 63.25);
        assert_eq!(err_payload.track_id.as_deref(), Some("track-42"));
        assert_eq!(err_payload.error.as_deref(), Some("seek decoder failed"));

        let ok_payload = build_native_seek_payload(Some(&item), &state, None);
        assert_eq!(ok_payload.position_sec, 63.25);
        assert!(ok_payload.error.is_none());
    }
}
