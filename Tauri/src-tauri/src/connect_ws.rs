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
            })),
            is_active_device: Arc::new(AtomicBool::new(false)),
            active_config: Arc::new(Mutex::new(None)),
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
    is_shuffle: bool,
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

    if is_shuffle && len > 1 {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.subsec_nanos() as usize)
            .unwrap_or(1);
        let mut candidate = nanos % len;
        if candidate == cur {
            candidate = (cur + 1) % len;
        }
        return Some(candidate);
    }

    if cur + 1 < len {
        Some(cur + 1)
    } else if mode == "all" {
        Some(0)
    } else {
        None
    }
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
fn update_android_media_service(item: &NativeQueueItem, is_playing: bool, position_sec: f64) {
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
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;DZD)V",
            &[
                jni::objects::JValue::Object(&title_j),
                jni::objects::JValue::Object(&artist_j),
                jni::objects::JValue::Object(&album_j),
                jni::objects::JValue::Object(&cover_j),
                jni::objects::JValue::Double(item.duration),
                jni::objects::JValue::Bool(if is_playing { 1 } else { 0 }),
                jni::objects::JValue::Double(position_sec),
            ],
        )?;
        Ok(())
    })();

    if let Err(e) = result {
        log::debug!("[ConnectWS] update_android_media_service failed: {}", e);
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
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
    update_android_media_service(item, is_playing, position_sec);
}

fn load_queue_index_async(
    app: AppHandle,
    queue_arc: Arc<Mutex<NativeQueueState>>,
    is_active_device: Arc<AtomicBool>,
    active_config: Arc<Mutex<Option<ConnectWsConfig>>>,
    next_index: usize,
) {
    let (item, queue_snapshot) = {
        let Ok(mut guard) = queue_arc.lock() else {
            return;
        };
        if next_index >= guard.items.len() {
            return;
        }
        guard.current_index = next_index as i64;
        (guard.items[next_index].clone(), guard.clone())
    };

    let payload = NativeQueueChangedPayload {
        current_index: next_index as i64,
        track_id: Some(item.id.clone()),
        is_playing: true,
        position_sec: 0.0,
    };
    let _ = app.emit("native-queue-changed", &payload);
    update_media_controls_for_item(&app, &item, true, 0.0);

    std::thread::Builder::new()
        .name("holad-native-queue-load".to_string())
        .spawn(move || {
            if let Some(audio_service) = app.try_state::<AudioService>() {
                audio_service.start_ticker_if_needed(app.clone());
                let player = audio_service.player();
                match player.load_source(&item.stream_url, true, None) {
                    Ok(state) => {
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
                    }
                }
            }
        })
        .ok();
}

pub fn decide_native_track_ended_next_index(
    is_active_device: bool,
    queue: &NativeQueueState,
) -> Option<usize> {
    if !is_active_device || queue.is_jam_follower || queue.items.is_empty() {
        return None;
    }
    compute_next_index(
        queue.items.len(),
        queue.current_index,
        &queue.repeat_mode,
        queue.is_shuffle,
        false,
    )
}

pub fn handle_native_track_ended(app: &AppHandle) -> bool {
    let Some(manager) = app.try_state::<ConnectWsManager>() else {
        return false;
    };
    let is_active = manager.is_active_device.load(Ordering::Acquire);
    let (is_eligible, next_idx) = {
        let Ok(guard) = manager.queue.lock() else {
            return false;
        };
        if !is_active || guard.is_jam_follower || guard.items.is_empty() {
            (false, None)
        } else {
            (true, decide_native_track_ended_next_index(is_active, &guard))
        }
    };

    if !is_eligible {
        return false;
    }

    if let Some(idx) = next_idx {
        load_queue_index_async(
            app.clone(),
            Arc::clone(&manager.queue),
            Arc::clone(&manager.is_active_device),
            Arc::clone(&manager.active_config),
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
        "nexttrack" => match compute_next_index(
            queue.items.len(),
            queue.current_index,
            &queue.repeat_mode,
            queue.is_shuffle,
            true,
        ) {
            Some(idx) => NativeMediaActionPlan::LoadIndex(idx),
            None => NativeMediaActionPlan::Unhandled,
        },
        "previoustrack" => {
            match compute_prev_index(queue.items.len(), queue.current_index, &queue.repeat_mode) {
                Some(idx) => NativeMediaActionPlan::LoadIndex(idx),
                None => NativeMediaActionPlan::Unhandled,
            }
        }
        "play" => NativeMediaActionPlan::Play,
        "pause" => NativeMediaActionPlan::Pause,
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

    match plan {
        NativeMediaActionPlan::Unhandled => false,
        NativeMediaActionPlan::LoadIndex(idx) => {
            load_queue_index_async(
                app.clone(),
                Arc::clone(&manager.queue),
                Arc::clone(&manager.is_active_device),
                Arc::clone(&manager.active_config),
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
            let state = player.play().unwrap_or_else(|_| player.get_state());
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
        NativeMediaActionPlan::Pause => {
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
        NativeMediaActionPlan::Seek(sec) => {
            let Some(audio_service) = app.try_state::<AudioService>() else {
                return false;
            };
            let player = audio_service.player();
            let state = player.seek(sec).unwrap_or_else(|_| player.get_state());
            if let Some(ref item) = current_item {
                update_media_controls_for_item(&app, item, state.is_playing, state.current_time);
            }
            let track_id = current_item.as_ref().map(|i| i.id.clone());
            let _ = app.emit(
                "native-playback-state-changed",
                NativePlaybackStateChangedPayload {
                    is_playing: state.is_playing,
                    position_sec: state.current_time,
                    track_id,
                },
            );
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
        Some("play" | "pause" | "toggle" | "toggleplay" | "seek" | "volume" | "next" | "prev" | "previous")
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

    match cmd.as_str() {
        "play" => {
            if let Some(audio_service) = app.try_state::<AudioService>() {
                audio_service.start_ticker_if_needed(app.clone());
                let player = audio_service.player();
                std::thread::spawn(move || {
                    let _ = player.play();
                });
            }
            true
        }
        "pause" => {
            if let Some(audio_service) = app.try_state::<AudioService>() {
                let player = audio_service.player();
                std::thread::spawn(move || {
                    let _ = player.pause();
                });
            }
            true
        }
        "toggle" | "toggleplay" => {
            if let Some(audio_service) = app.try_state::<AudioService>() {
                audio_service.start_ticker_if_needed(app.clone());
                let player = audio_service.player();
                std::thread::spawn(move || {
                    let state = player.get_state();
                    if state.is_playing {
                        let _ = player.pause();
                    } else {
                        let _ = player.play();
                    }
                });
            }
            true
        }
        "seek" => {
            if let Some(pos) = extract_seek_seconds(data) {
                if pos.is_finite() && pos >= 0.0 {
                    if let Some(audio_service) = app.try_state::<AudioService>() {
                        let player = audio_service.player();
                        std::thread::spawn(move || {
                            let _ = player.seek(pos);
                        });
                    }
                }
            }
            true
        }
        "volume" => {
            if let Some(vol) = extract_f64_param(data, &["volume", "level"]) {
                if vol.is_finite() {
                    let clamped = (vol as f32).clamp(0.0, 1.0);
                    if let Some(audio_service) = app.try_state::<AudioService>() {
                        let player = audio_service.player();
                        std::thread::spawn(move || {
                            let _ = player.set_volume(clamped);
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
                compute_next_index(
                    guard.items.len(),
                    guard.current_index,
                    &guard.repeat_mode,
                    guard.is_shuffle,
                    true,
                )
            };
            if let Some(idx) = next_idx {
                load_queue_index_async(
                    app.clone(),
                    Arc::clone(queue_arc),
                    Arc::clone(is_active_device),
                    Arc::clone(active_config),
                    idx,
                );
            }
            true
        }
        "prev" | "previous" => {
            let prev_idx = {
                let Ok(guard) = queue_arc.lock() else {
                    return true;
                };
                compute_prev_index(guard.items.len(), guard.current_index, &guard.repeat_mode)
            };
            if let Some(idx) = prev_idx {
                load_queue_index_async(
                    app.clone(),
                    Arc::clone(queue_arc),
                    Arc::clone(is_active_device),
                    Arc::clone(active_config),
                    idx,
                );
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
        if val.is_null() {
            is_active_device.store(false, Ordering::SeqCst);
        } else if let Some(s) = val.as_str() {
            is_active_device.store(s == device_id, Ordering::SeqCst);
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
    let mut ever_connected = false;

    while !stop_flag.load(Ordering::Acquire) && generation.load(Ordering::Acquire) == my_gen {
        let _ = app.emit(
            "connect-ws:status",
            serde_json::json!({
                "status": if attempt == 0 { "connecting" } else { "reconnecting" },
                "attempt": attempt,
                "roomId": config.room_id,
                "deviceId": config.device_id,
                "generation": my_gen,
            }),
        );

        let mut last_error: Option<String> = None;
        match tungstenite::connect(config.ws_url.as_str()) {
            Ok((mut socket, _resp)) => {
                ever_connected = true;
                configure_socket_timeout(&socket);
                attempt = 0;

                if let Ok(join_msg) = build_join_room_message(&config) {
                    if let Err(e) = socket.send(Message::Text(join_msg.into())) {
                        log::warn!("[ConnectWS] Failed to send holad_joinRoom: {}", e);
                        let _ = socket.close(None);
                        continue;
                    }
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
                            break;
                        }
                    }
                }

                if auth_failed {
                    break;
                }
            }
            Err(e) => {
                let err_str = e.to_string();
                log::warn!("[ConnectWS] Connection failed (attempt {}): {}", attempt, err_str);
                last_error = Some(err_str.clone());
                if !ever_connected && attempt >= 2 {
                    let _ = app.emit(
                        "connect-ws:status",
                        serde_json::json!({
                            "status": "fallback",
                            "attempt": attempt,
                            "error": err_str,
                            "roomId": config.room_id,
                            "deviceId": config.device_id,
                            "generation": my_gen,
                        }),
                    );
                    return;
                }
            }
        }

        if stop_flag.load(Ordering::Acquire) || generation.load(Ordering::Acquire) != my_gen {
            break;
        }

        let delay_ms = compute_reconnect_delay_ms(attempt);
        attempt = attempt.saturating_add(1);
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

#[tauri::command]
pub fn audio_sync_native_queue(
    manager: State<'_, ConnectWsManager>,
    items: Vec<NativeQueueItem>,
    current_index: i64,
    repeat_mode: String,
    is_shuffle: bool,
    is_jam_follower: Option<bool>,
) -> Result<(), String> {
    let mut guard = manager
        .queue
        .lock()
        .map_err(|_| "Failed to lock NativeQueueState".to_string())?;
    guard.items = items;
    guard.current_index = current_index;
    guard.repeat_mode = normalize_repeat_mode(&repeat_mode);
    guard.is_shuffle = is_shuffle;
    guard.is_jam_follower = is_jam_follower.unwrap_or(false);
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

        // Shuffle with multiple items never returns same index
        let shuffled = compute_next_index(4, 2, "off", true, true).unwrap();
        assert!(shuffled < 4);
        assert_ne!(shuffled, 2);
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
        };
        let mut queue = NativeQueueState {
            items: vec![item.clone(), item],
            current_index: 0,
            repeat_mode: "off".to_string(),
            is_shuffle: false,
            is_jam_follower: false,
        };

        assert_eq!(decide_native_track_ended_next_index(false, &queue), None);
        assert_eq!(decide_native_track_ended_next_index(true, &queue), Some(1));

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
        };
        let mut queue = NativeQueueState {
            items: Vec::new(),
            current_index: 0,
            repeat_mode: "off".to_string(),
            is_shuffle: false,
            is_jam_follower: false,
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
}
