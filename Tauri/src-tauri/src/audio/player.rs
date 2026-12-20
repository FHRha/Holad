use std::collections::VecDeque;
use std::f32::consts::FRAC_PI_2;
use std::io::BufReader;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rodio::cpal::traits::{DeviceTrait, HostTrait};
use rodio::source::SeekError;
use rodio::{ChannelCount, Decoder, DeviceSinkBuilder, MixerDeviceSink, Player, SampleRate, Source};
use serde::{Deserialize, Serialize};
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use tauri::ipc::Channel;

use super::dsp::{CompressorParams, CompressorSource};
use super::stream::{MediaInput, StreamCache};
use super::visualizer::{VisualizerEngine, VisualizerTapSource};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackStatus {
    Idle,
    Loading,
    Playing,
    Paused,
    Ended,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioState {
    pub status: PlaybackStatus,
    pub current_time: f64,
    pub duration: f64,
    pub volume: f32,
    pub is_playing: bool,
    pub url: Option<String>,
    pub buffered_percent: f32,
    pub generation: u64,
    pub playback_rate: f32,
    pub loop_enabled: bool,
    pub compressor_enabled: bool,
    pub output_device_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

pub(crate) struct PlaybackMetadata {
    pub(crate) url: String,
    pub(crate) duration: f64,
    pub(crate) volume: f32,
    pub(crate) duck_factor: f32,
    pub(crate) playback_rate: f32,
    pub(crate) loop_enabled: bool,
    pub(crate) status: PlaybackStatus,
    pub(crate) position_secs: f64,
    pub(crate) start_offset_secs: f64,
    pub(crate) track_base_pos_secs: f64,
    pub(crate) buffered_percent: f32,
    pub(crate) generation: u64,
    pub(crate) is_crossfading: bool,
    pub(crate) pause_requested: bool,
}

impl PlaybackMetadata {
    pub(crate) fn dummy(url: &str) -> Arc<Mutex<Self>> {
        Arc::new(Mutex::new(Self {
            url: url.to_string(),
            duration: 0.0,
            volume: 1.0,
            duck_factor: 1.0,
            playback_rate: 1.0,
            loop_enabled: false,
            status: PlaybackStatus::Loading,
            position_secs: 0.0,
            start_offset_secs: 0.0,
            track_base_pos_secs: 0.0,
            buffered_percent: 0.0,
            generation: 1,
            is_crossfading: false,
            pause_requested: false,
        }))
    }

    pub(crate) fn clamped_position(&self, raw_player_pos: f64) -> f64 {
        let total = (self.start_offset_secs + raw_player_pos - self.track_base_pos_secs).max(0.0);
        if self.duration > 0.0 {
            total.min(self.duration)
        } else {
            total
        }
    }
}

fn is_input_complete(input: &MediaInput) -> bool {
    match input {
        MediaInput::Local { .. } => true,
        MediaInput::Progressive(stream) => stream.is_finished_ok(),
    }
}

/// Clamps a requested seek position to `[0.0, (duration - 0.5).max(0.0)]` when `duration > 0.0`.
pub fn clamp_seek_position(pos: f64, duration: f64) -> f64 {
    let clamped = pos.max(0.0);
    if duration > 0.0 {
        clamped.min((duration - 0.5).max(0.0))
    } else {
        clamped
    }
}

fn sink_recovery_snapshot(meta: &PlaybackMetadata, player_pos: f64) -> (String, f64, bool, bool) {
    let active_url = meta.url.clone();
    let was_playing = meta.status == PlaybackStatus::Playing;
    let should_restore =
        !active_url.is_empty() && (was_playing || meta.status == PlaybackStatus::Paused);
    let saved_pos = if player_pos > 0.0 {
        meta.clamped_position(player_pos)
    } else {
        meta.position_secs
    };
    (active_url, saved_pos, was_playing, should_restore)
}

const SINK_RECOVERY_COOLDOWN: Duration = Duration::from_secs(2);

struct ActiveTrackSource {
    url: String,
    input: MediaInput,
    duration: f64,
    cancel: Arc<AtomicBool>,
}

struct ActiveCrossfade {
    cancel: Arc<AtomicBool>,
    outgoing_player: Option<Arc<Player>>,
    outgoing_url: Option<String>,
    outgoing_input: Option<MediaInput>,
    outgoing_source_cancel: Option<Arc<AtomicBool>>,
}

struct QueuedTrack {
    url: String,
    duration: f64,
    started: Arc<AtomicBool>,
    generation: u64,
    input: MediaInput,
    cancel: Arc<AtomicBool>,
}

/// Source wrapper that sets an atomic flag on the very first sample pulled by `rodio::Player`,
/// enabling exact 0ms gapless track transition detection.
pub struct TrackBoundarySource<S>
where
    S: Source<Item = f32>,
{
    inner: S,
    started: Arc<AtomicBool>,
    notified: bool,
}

impl<S> TrackBoundarySource<S>
where
    S: Source<Item = f32>,
{
    pub fn new(inner: S, started: Arc<AtomicBool>) -> Self {
        Self {
            inner,
            started,
            notified: false,
        }
    }
}

impl<S> Iterator for TrackBoundarySource<S>
where
    S: Source<Item = f32>,
{
    type Item = f32;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        if !self.notified {
            self.notified = true;
            self.started.store(true, Ordering::Release);
        }
        self.inner.next()
    }
}

impl<S> Source for TrackBoundarySource<S>
where
    S: Source<Item = f32>,
{
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }

    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        self.inner.try_seek(pos)
    }
}

/// Calculates outgoing and incoming deck gain values for a normalized time `t` in `[0.0, 1.0]`.
/// Matches `client/src/audio/crossfade.ts` (`calculateCrossfadeGains`).
pub fn calculate_crossfade_gains(
    t: f32,
    curve: &str,
    tension_x: Option<f32>,
    tension_y: Option<f32>,
) -> (f32, f32) {
    let clamped_t = t.clamp(0.0, 1.0);

    if curve == "linear" {
        return (1.0 - clamped_t, clamped_t);
    }

    let default_y = match curve {
        "exponential" => 0.35,
        _ => 0.707,
    };

    let xc = tension_x.unwrap_or(0.5).clamp(0.25, 0.75);
    let yc = tension_y.unwrap_or(default_y).clamp(0.05, 0.95);

    if curve == "equalPower" && (xc - 0.5).abs() < 0.005 && (yc - 0.707).abs() < 0.005 {
        return (
            (clamped_t * FRAC_PI_2).cos(),
            ((1.0 - clamped_t) * FRAC_PI_2).cos(),
        );
    }

    let denom = clamped_t * (1.0 - xc) + (1.0 - clamped_t) * xc;
    let tau = if denom > 0.0 {
        (clamped_t * (1.0 - xc)) / denom
    } else {
        clamped_t
    };

    let p = -yc.log2();
    let in_gain = tau.powf(p).clamp(0.0, 1.0);
    let out_gain = (1.0 - tau).powf(p).clamp(0.0, 1.0);

    (out_gain, in_gain)
}

/// Clamps requested crossfade duration against outgoing remaining time and 40% of incoming duration
/// when those durations are known (> 0), matching Web `AudioEngine.ts`.
pub fn clamp_crossfade_duration(
    requested_secs: f64,
    outgoing_remaining_secs: f64,
    incoming_duration_secs: f64,
) -> f64 {
    let mut dur = requested_secs.max(0.1);
    if outgoing_remaining_secs > 0.0 {
        dur = dur.min(outgoing_remaining_secs);
    }
    if incoming_duration_secs > 0.0 {
        dur = dur.min(incoming_duration_secs * 0.4);
    }
    dur.max(0.1)
}

pub struct AudioPlayer {
    sink: Mutex<Option<MixerDeviceSink>>,
    sink_invalidated: Arc<AtomicBool>,
    player: Mutex<Option<Arc<Player>>>,
    load_lock: Mutex<()>,
    pub(crate) meta: Arc<Mutex<PlaybackMetadata>>,
    active_source: Mutex<Option<ActiveTrackSource>>,
    active_crossfade: Mutex<Option<ActiveCrossfade>>,
    stream_cache: Mutex<StreamCache>,
    queued_tracks: Mutex<VecDeque<QueuedTrack>>,
    selected_device_id: Mutex<Option<String>>,
    last_sink_recovery_attempt: Mutex<Option<Instant>>,
    compressor_params: Arc<CompressorParams>,
    visualizer: VisualizerEngine,
}

impl Default for AudioPlayer {
    fn default() -> Self {
        Self::new()
    }
}

impl AudioPlayer {
    pub fn new() -> Self {
        Self::with_cache_dir(None)
    }

    pub fn with_cache_dir(cache_dir: Option<PathBuf>) -> Self {
        Self {
            sink: Mutex::new(None),
            sink_invalidated: Arc::new(AtomicBool::new(false)),
            player: Mutex::new(None),
            load_lock: Mutex::new(()),
            meta: Arc::new(Mutex::new(PlaybackMetadata {
                url: String::new(),
                duration: 0.0,
                volume: 1.0,
                duck_factor: 1.0,
                playback_rate: 1.0,
                loop_enabled: false,
                status: PlaybackStatus::Idle,
                position_secs: 0.0,
                start_offset_secs: 0.0,
                track_base_pos_secs: 0.0,
                buffered_percent: 0.0,
                generation: 0,
                is_crossfading: false,
                pause_requested: false,
            })),
            active_source: Mutex::new(None),
            active_crossfade: Mutex::new(None),
            stream_cache: Mutex::new(StreamCache::new(cache_dir)),
            queued_tracks: Mutex::new(VecDeque::new()),
            selected_device_id: Mutex::new(None),
            last_sink_recovery_attempt: Mutex::new(None),
            compressor_params: Arc::new(CompressorParams::new()),
            visualizer: VisualizerEngine::new(),
        }
    }

    pub fn set_cache_dir(&self, dir: PathBuf) {
        self.stream_cache.lock().unwrap().set_cache_dir(dir);
    }

    /// Sets a fallback duration hint for the currently loaded URL when container probing returned `0.0`.
    pub fn set_duration_hint(&self, url: &str, duration_secs: f64) {
        if !duration_secs.is_finite() || duration_secs <= 0.0 {
            return;
        }
        let mut meta = self.meta.lock().unwrap();
        if meta.url == url && meta.duration <= 0.0 {
            meta.duration = duration_secs;
        }
    }

    fn open_sink_for_device(
        device_id: Option<&str>,
        sink_invalidated: Arc<AtomicBool>,
    ) -> Result<MixerDeviceSink, String> {
        let make_error_cb = || {
            let invalidated = Arc::clone(&sink_invalidated);
            move |err: rodio::cpal::Error| {
                log::error!(
                    "[AudioPlayer] Output stream error (marking sink invalidated): {:?}",
                    err
                );
                invalidated.store(true, Ordering::Release);
            }
        };

        if let Some(target_id) = device_id {
            let host = rodio::cpal::default_host();
            if let Ok(devices) = host.output_devices() {
                for dev in devices {
                    let id_match = dev.id().ok().map(|id| id.to_string()).as_deref() == Some(target_id);
                    let name_match = dev
                        .description()
                        .ok()
                        .map(|d| d.name().to_string())
                        .as_deref()
                        == Some(target_id);
                    if id_match || name_match {
                        match DeviceSinkBuilder::from_device(dev)
                            .and_then(|b| b.with_error_callback(make_error_cb()).open_stream())
                        {
                            Ok(mut s) => {
                                s.log_on_drop(false);
                                return Ok(s);
                            }
                            Err(e) => {
                                log::warn!(
                                    "[AudioPlayer] Failed to open selected device '{}': {:?}, falling back to default",
                                    target_id,
                                    e
                                );
                            }
                        }
                    }
                }
            }
        }

        match DeviceSinkBuilder::from_default_device()
            .and_then(|b| b.with_error_callback(make_error_cb()).open_sink_or_fallback())
            .or_else(|_| DeviceSinkBuilder::open_default_sink())
        {
            Ok(mut s) => {
                s.log_on_drop(false);
                Ok(s)
            }
            Err(e) => Err(format!("No audio output device available: {:?}", e)),
        }
    }

    fn ensure_device_sink(&self) -> Result<(), String> {
        let mut sink_guard = self.sink.lock().unwrap();
        let invalidated = self.sink_invalidated.load(Ordering::Acquire);
        if sink_guard.is_some() && !invalidated {
            return Ok(());
        }
        if invalidated {
            log::warn!("[AudioPlayer] Output sink was invalidated, rebuilding...");
            *sink_guard = None;
            self.sink_invalidated.store(false, Ordering::Release);
        }

        let dev_id = self.selected_device_id.lock().unwrap().clone();
        let sink = Self::open_sink_for_device(dev_id.as_deref(), Arc::clone(&self.sink_invalidated))?;
        *sink_guard = Some(sink);
        Ok(())
    }

    fn cancel_queued_tracks(&self) {
        // Drop queued entries without cancelling their underlying ProgressiveMediaStream:
        // StreamCache shares the same handle/cancel token, so cancelling here would poison
        // preloaded tracks right before skipping to them.
        let mut queue = self.queued_tracks.lock().unwrap();
        queue.clear();
    }

    fn cancel_active_crossfade(&self) {
        let prev = self.active_crossfade.lock().unwrap().take();
        if let Some(cf) = prev {
            cf.cancel.store(true, Ordering::Release);
            if let Some(old_player) = cf.outgoing_player {
                old_player.stop();
            }
            if let (Some(src_cancel), Some(out_input)) =
                (cf.outgoing_source_cancel, cf.outgoing_input)
            {
                if !is_input_complete(&out_input) {
                    src_cancel.store(true, Ordering::Release);
                    out_input.cancel();
                    if let Some(ref url) = cf.outgoing_url {
                        self.stream_cache.lock().unwrap().remove(url);
                    }
                }
            }
            let target_vol = self
                .meta
                .lock()
                .map(|m| m.volume * m.duck_factor)
                .unwrap_or(1.0);
            if let Ok(player_guard) = self.player.lock() {
                if let Some(ref player) = *player_guard {
                    player.set_volume(target_vol);
                }
            }
        }
        if let Ok(mut meta) = self.meta.lock() {
            meta.is_crossfading = false;
        }
    }

    fn cancel_track_source_if_incomplete(
        &self,
        url: &str,
        input: &MediaInput,
        cancel: &Arc<AtomicBool>,
    ) {
        if !is_input_complete(input) {
            cancel.store(true, Ordering::Release);
            input.cancel();
            self.stream_cache.lock().unwrap().remove(url);
        }
    }

    fn cancel_source_if_incomplete(src: &ActiveTrackSource) {
        if !is_input_complete(&src.input) {
            src.cancel.store(true, Ordering::Release);
            src.input.cancel();
        }
    }

    fn acquire_media_input(
        &self,
        path_or_url: &str,
        generation: u64,
        meta_arc: Arc<Mutex<PlaybackMetadata>>,
    ) -> Result<(MediaInput, f64, Arc<AtomicBool>), String> {
        // Reuse cached RAM or disk handle if URL matches
        if let Some((input, mut duration, cancel)) = self.stream_cache.lock().unwrap().get(path_or_url) {
            if duration <= 0.0 {
                duration = Self::probe_duration(&input).unwrap_or(0.0);
            }
            if let Ok(mut meta) = meta_arc.lock() {
                if meta.generation == generation {
                    meta.buffered_percent = 100.0;
                }
            }
            return Ok((input, duration, cancel));
        }

        let cancel = Arc::new(AtomicBool::new(false));
        let input = MediaInput::open(path_or_url, meta_arc, generation, Arc::clone(&cancel))?;
        let duration = Self::probe_duration(&input).unwrap_or(0.0);

        if let Ok(cached_handle) = input.clone_handle() {
            self.stream_cache.lock().unwrap().insert(
                path_or_url.to_string(),
                cached_handle,
                duration,
                Arc::clone(&cancel),
            );
        }

        Ok((input, duration, cancel))
    }

    fn append_dsp_pipeline<S>(&self, player: &Player, source: S, boundary_flag: Option<Arc<AtomicBool>>)
    where
        S: Source<Item = f32> + Send + 'static,
    {
        let comp = CompressorSource::new(source, Arc::clone(&self.compressor_params));
        let tapped = VisualizerTapSource::new(
            comp,
            self.visualizer.active_flag(),
            self.visualizer.gain_handle(),
            self.visualizer.producer_handle(),
        );
        if let Some(flag) = boundary_flag {
            player.append(TrackBoundarySource::new(tapped, flag));
        } else {
            player.append(tapped);
        }
    }

    fn decode_and_append(
        &self,
        player: &Player,
        input: MediaInput,
        start_pos: f64,
        boundary_flag: Option<Arc<AtomicBool>>,
    ) -> Result<(), String> {
        let decoder = Decoder::try_from(BufReader::new(input))
            .map_err(|e| format!("Failed to decode audio: {:?}", e))?;

        if start_pos > 0.0 {
            let skipped = decoder.skip_duration(Duration::from_secs_f64(start_pos));
            self.append_dsp_pipeline(player, skipped, boundary_flag);
        } else {
            self.append_dsp_pipeline(player, decoder, boundary_flag);
        }
        Ok(())
    }

    fn build_configured_player(
        &self,
        decode_handle: MediaInput,
        start_pos: f64,
        volume: f32,
        rate: f32,
        start_paused: bool,
        boundary_flag: Option<Arc<AtomicBool>>,
    ) -> Result<Arc<Player>, String> {
        let new_player = {
            let sink_guard = self.sink.lock().unwrap();
            let mixer_sink = sink_guard.as_ref().ok_or("Audio sink not initialized")?;
            Player::connect_new(mixer_sink.mixer())
        };

        new_player.pause();
        new_player.set_volume(volume);
        new_player.set_speed(rate);

        if let Err(e) = self.decode_and_append(&new_player, decode_handle, start_pos, boundary_flag)
        {
            new_player.stop();
            return Err(e);
        }

        if !start_paused {
            new_player.play();
        }

        Ok(Arc::new(new_player))
    }

    pub fn load_source(
        &self,
        path_or_url: &str,
        autoplay: bool,
        position_secs: Option<f64>,
    ) -> Result<AudioState, String> {
        let initial_pos = position_secs.unwrap_or(0.0).max(0.0);

        // Bump generation and mark Loading before waiting on load_lock so any concurrent
        // in-flight load sees the newer generation and aborts without playing.
        // Keep the old player running while opening/probing the new input to avoid silence gaps.
        let current_gen = {
            let mut meta = self.meta.lock().unwrap();
            meta.generation = meta.generation.wrapping_add(1);
            meta.is_crossfading = false;
            meta.url = path_or_url.to_string();
            meta.duration = 0.0;
            meta.status = PlaybackStatus::Loading;
            meta.buffered_percent = 0.0;
            meta.position_secs = initial_pos;
            meta.start_offset_secs = initial_pos;
            meta.track_base_pos_secs = 0.0;
            meta.pause_requested = !autoplay;
            meta.generation
        };

        self.cancel_queued_tracks();
        self.cancel_active_crossfade();

        let _load_guard = self.load_lock.lock().unwrap();

        if self.meta.lock().unwrap().generation != current_gen {
            return Ok(self.get_state());
        }

        let mark_error = || {
            if let Ok(mut meta) = self.meta.lock() {
                if meta.generation == current_gen {
                    meta.status = PlaybackStatus::Error;
                }
            }
        };

        if let Err(e) = self.ensure_device_sink() {
            mark_error();
            crate::session_log::error("Audio", format!("load_source sink err: {}", e));
            return Err(e);
        }
        self.cancel_queued_tracks();
        self.cancel_active_crossfade();

        let (input, duration_secs, cancel) =
            match self.acquire_media_input(path_or_url, current_gen, Arc::clone(&self.meta)) {
                Ok(res) => res,
                Err(e) => {
                    mark_error();
                    crate::session_log::error("Audio", format!("load_source open err: {}", e));
                    return Err(e);
                }
            };

        if self.meta.lock().unwrap().generation != current_gen {
            self.cancel_track_source_if_incomplete(path_or_url, &input, &cancel);
            return Ok(self.get_state());
        }

        let decode_handle = match input.clone_handle() {
            Ok(h) => h,
            Err(e) => {
                mark_error();
                return Err(format!("Failed to clone media handle: {}", e));
            }
        };

        let (current_volume, duck_factor, playback_rate) = {
            let meta = self.meta.lock().unwrap();
            (meta.volume, meta.duck_factor, meta.playback_rate)
        };

        let new_player_arc = match self.build_configured_player(
            decode_handle,
            initial_pos,
            current_volume * duck_factor,
            playback_rate,
            true,
            None,
        ) {
            Ok(p) => p,
            Err(e) => {
                mark_error();
                return Err(e);
            }
        };

        let mut aborted = false;
        {
            let mut player_guard = self.player.lock().unwrap();
            let mut meta = self.meta.lock().unwrap();
            if meta.generation != current_gen {
                aborted = true;
            } else {
                let should_play = autoplay && !meta.pause_requested;
                if should_play {
                    new_player_arc.play();
                } else {
                    new_player_arc.pause();
                }
                if let Some(old_player) = player_guard.take() {
                    old_player.stop();
                }
                *player_guard = Some(Arc::clone(&new_player_arc));
                meta.url = path_or_url.to_string();
                meta.duration = duration_secs;
                meta.status = if should_play {
                    PlaybackStatus::Playing
                } else {
                    PlaybackStatus::Paused
                };
                meta.position_secs = initial_pos;
                meta.start_offset_secs = initial_pos;
                meta.track_base_pos_secs = 0.0;
                meta.pause_requested = false;
            }
        }

        if aborted {
            new_player_arc.stop();
            self.cancel_track_source_if_incomplete(path_or_url, &input, &cancel);
            return Ok(self.get_state());
        }

        let old_src = {
            let mut active = self.active_source.lock().unwrap();
            active.replace(ActiveTrackSource {
                url: path_or_url.to_string(),
                input,
                duration: duration_secs,
                cancel,
            })
        };
        if let Some(old_src) = old_src {
            self.cancel_track_source_if_incomplete(&old_src.url, &old_src.input, &old_src.cancel);
        }

        crate::session_log::info(
            "Audio",
            format!(
                "load_source ok gen={} dur={:.1}s autoplay={} pos={:.1}s",
                current_gen, duration_secs, autoplay, initial_pos
            ),
        );
        Ok(self.get_state())
    }

    /// Preloads a track in the 3-track RAM/disk cache without interrupting current playback.
    pub fn preload(&self, path_or_url: &str) -> Result<AudioState, String> {
        {
            let mut cache = self.stream_cache.lock().unwrap();
            if cache.contains_ram(path_or_url) || cache.get(path_or_url).is_some() {
                return Ok(self.get_state());
            }
        }

        // Use an isolated dummy metadata arc so preloading never clobbers the playing track's buffered_percent
        let dummy_meta = PlaybackMetadata::dummy(path_or_url);

        let cancel = Arc::new(AtomicBool::new(false));
        let input = MediaInput::open(path_or_url, dummy_meta, 1, Arc::clone(&cancel))?;
        let duration = Self::probe_duration(&input).unwrap_or(0.0);

        self.stream_cache.lock().unwrap().insert(
            path_or_url.to_string(),
            input,
            duration,
            cancel,
        );

        Ok(self.get_state())
    }

    /// Appends the next track directly onto the active `rodio::Player` for true 0ms gapless transition.
    pub fn queue_gapless(&self, path_or_url: &str) -> Result<AudioState, String> {
        if self.meta.lock().unwrap().loop_enabled {
            return Ok(self.get_state());
        }

        let player_arc = {
            let guard = self.player.lock().unwrap();
            guard.clone()
        };

        let Some(player) = player_arc else {
            return self.load_source(path_or_url, true, None);
        };

        if player.empty() {
            return Err("Cannot queue gapless while player is empty".to_string());
        }

        let dummy_meta = PlaybackMetadata::dummy(path_or_url);

        let (input, duration, cancel) = self.acquire_media_input(path_or_url, 1, dummy_meta)?;
        let decode_handle = input
            .clone_handle()
            .map_err(|e| format!("Failed to clone gapless handle: {}", e))?;

        let next_gen = {
            let meta = self.meta.lock().unwrap();
            meta.generation.wrapping_add(1)
        };

        let started_flag = Arc::new(AtomicBool::new(false));
        self.decode_and_append(&player, decode_handle, 0.0, Some(Arc::clone(&started_flag)))?;

        {
            let mut queue = self.queued_tracks.lock().unwrap();
            queue.push_back(QueuedTrack {
                url: path_or_url.to_string(),
                duration,
                started: started_flag,
                generation: next_gen,
                input,
                cancel,
            });
        }

        Ok(self.get_state())
    }

    pub fn crossfade(
        &self,
        path_or_url: &str,
        duration_secs: f64,
        curve: Option<&str>,
        tension_x: Option<f32>,
        tension_y: Option<f32>,
    ) -> Result<AudioState, String> {
        self.ensure_device_sink()?;
        self.cancel_queued_tracks();
        self.cancel_active_crossfade();

        let was_playing = {
            let player_guard = self.player.lock().unwrap();
            player_guard
                .as_ref()
                .map(|p| !p.is_paused() && !p.empty())
                .unwrap_or(false)
        };

        if !was_playing || duration_secs <= 0.05 {
            return self.load_source(path_or_url, true, None);
        }

        let _load_guard = self.load_lock.lock().unwrap();

        let (current_gen, outgoing_remaining_secs) = {
            let mut meta = self.meta.lock().unwrap();
            let rem = if meta.duration > 0.0 {
                (meta.duration - meta.position_secs).max(0.0)
            } else {
                0.0
            };
            meta.generation = meta.generation.wrapping_add(1);
            meta.is_crossfading = true;
            meta.buffered_percent = 0.0;
            meta.pause_requested = false;
            (meta.generation, rem)
        };

        let reset_crossfading_on_err = || {
            if let Ok(mut meta) = self.meta.lock() {
                if meta.generation == current_gen {
                    meta.is_crossfading = false;
                }
            }
        };

        crate::session_log::info(
            "Audio",
            format!("crossfade start dur={:.2}s curve={:?}", duration_secs, curve),
        );
        let (input, duration_secs_total, cancel) = match self.acquire_media_input(
            path_or_url,
            current_gen,
            Arc::clone(&self.meta),
        ) {
            Ok(res) => res,
            Err(e) => {
                reset_crossfading_on_err();
                crate::session_log::error("Audio", format!("crossfade open err: {}", e));
                return Err(e);
            }
        };

        if self.meta.lock().unwrap().generation != current_gen {
            self.cancel_track_source_if_incomplete(path_or_url, &input, &cancel);
            return Ok(self.get_state());
        }

        let decode_handle = match input.clone_handle() {
            Ok(h) => h,
            Err(e) => {
                reset_crossfading_on_err();
                return Err(format!("Failed to clone crossfade handle: {}", e));
            }
        };

        let (current_volume, duck_factor, playback_rate) = {
            let meta = self.meta.lock().unwrap();
            (meta.volume, meta.duck_factor, meta.playback_rate)
        };

        let new_player_arc = match self.build_configured_player(
            decode_handle,
            0.0,
            0.0,
            playback_rate,
            true,
            None,
        ) {
            Ok(p) => p,
            Err(e) => {
                reset_crossfading_on_err();
                crate::session_log::error("Audio", format!("crossfade decode err: {}", e));
                return Err(e);
            }
        };
        let mut aborted = false;
        let mut paused_during_load = false;

        let old_player_opt = {
            let mut player_guard = self.player.lock().unwrap();
            let mut meta = self.meta.lock().unwrap();
            if meta.generation != current_gen {
                aborted = true;
                None
            } else {
                paused_during_load = meta.pause_requested;
                let old = player_guard.take();
                *player_guard = Some(Arc::clone(&new_player_arc));
                meta.url = path_or_url.to_string();
                meta.duration = duration_secs_total;
                meta.position_secs = 0.0;
                meta.start_offset_secs = 0.0;
                meta.track_base_pos_secs = 0.0;
                meta.pause_requested = false;
                if paused_during_load {
                    new_player_arc.set_volume(current_volume * duck_factor);
                    new_player_arc.pause();
                    meta.status = PlaybackStatus::Paused;
                    meta.is_crossfading = false;
                } else {
                    new_player_arc.play();
                    meta.status = PlaybackStatus::Playing;
                }
                old
            }
        };

        if aborted {
            new_player_arc.stop();
            self.cancel_track_source_if_incomplete(path_or_url, &input, &cancel);
            return Ok(self.get_state());
        }

        let old_source_opt = {
            let mut active = self.active_source.lock().unwrap();
            let old = active.take();
            *active = Some(ActiveTrackSource {
                url: path_or_url.to_string(),
                input,
                duration: duration_secs_total,
                cancel,
            });
            old
        };

        if paused_during_load {
            if let Some(old) = old_player_opt {
                old.stop();
            }
            if let Some(old_src) = old_source_opt {
                self.cancel_track_source_if_incomplete(
                    &old_src.url,
                    &old_src.input,
                    &old_src.cancel,
                );
            }
            return Ok(self.get_state());
        }

        let cf_cancel = Arc::new(AtomicBool::new(false));
        {
            let mut active_cf = self.active_crossfade.lock().unwrap();
            *active_cf = Some(ActiveCrossfade {
                cancel: Arc::clone(&cf_cancel),
                outgoing_player: old_player_opt.clone(),
                outgoing_url: old_source_opt.as_ref().map(|s| s.url.clone()),
                outgoing_input: old_source_opt
                    .as_ref()
                    .and_then(|s| s.input.clone_handle().ok()),
                outgoing_source_cancel: old_source_opt.as_ref().map(|s| Arc::clone(&s.cancel)),
            });
        }

        let fade_new = Arc::clone(&new_player_arc);
        let crossfade_dur =
            clamp_crossfade_duration(duration_secs, outgoing_remaining_secs, duration_secs_total);
        let target_vol = current_volume * duck_factor;
        let curve_type = curve.unwrap_or("equalPower").to_string();
        let meta_arc = Arc::clone(&self.meta);

        std::thread::Builder::new()
            .name("holad-audio-crossfade".to_string())
            .spawn(move || {
                let steps = (crossfade_dur * 50.0).round().max(10.0) as usize;
                let step_dur = Duration::from_secs_f64(crossfade_dur / steps as f64);

                let handle_cancel = || {
                    if let Some(ref old) = old_player_opt {
                        old.stop();
                    }
                    if let Some(ref old_src) = old_source_opt {
                        Self::cancel_source_if_incomplete(old_src);
                    }
                    // Restore target volume if `fade_new` is still the active generation
                    // so resuming after a pause mid-crossfade doesn't stay quiet.
                    if let Ok(meta) = meta_arc.lock() {
                        if meta.generation == current_gen {
                            fade_new.set_volume(meta.volume * meta.duck_factor);
                        }
                    }
                };

                for i in 1..=steps {
                    if cf_cancel.load(Ordering::Acquire) {
                        handle_cancel();
                        return;
                    }
                    std::thread::sleep(step_dur);
                    if cf_cancel.load(Ordering::Acquire) {
                        handle_cancel();
                        return;
                    }

                    let progress = i as f32 / steps as f32;
                    let (out_gain, in_gain) =
                        calculate_crossfade_gains(progress, &curve_type, tension_x, tension_y);

                    let current_target = meta_arc
                        .lock()
                        .map(|m| m.volume * m.duck_factor)
                        .unwrap_or(target_vol);
                    fade_new.set_volume(in_gain * current_target);
                    if let Some(ref old) = old_player_opt {
                        old.set_volume(out_gain * current_target);
                    }
                }

                if cf_cancel.load(Ordering::Acquire) {
                    handle_cancel();
                    return;
                }
                let current_target = meta_arc
                    .lock()
                    .map(|m| m.volume * m.duck_factor)
                    .unwrap_or(target_vol);
                fade_new.set_volume(current_target);
                if let Some(ref old) = old_player_opt {
                    old.stop();
                }
                if let Some(old_src) = old_source_opt {
                    Self::cancel_source_if_incomplete(&old_src);
                }

                if let Ok(mut meta) = meta_arc.lock() {
                    if meta.generation == current_gen {
                        meta.is_crossfading = false;
                    }
                }
            })
            .expect("Failed to spawn crossfade thread");

        Ok(self.get_state())
    }

    pub fn play(&self) -> Result<AudioState, String> {
        if self.sink_invalidated.load(Ordering::Acquire) {
            let should_recover = {
                let meta = self.meta.lock().unwrap();
                !meta.url.is_empty()
                    && (meta.status == PlaybackStatus::Playing
                        || meta.status == PlaybackStatus::Paused)
            };
            if should_recover {
                let _ = self.recover_output_sink()?;
            }
        }

        let player_guard = self.player.lock().unwrap();
        let mut meta = self.meta.lock().unwrap();
        if let Some(ref player) = *player_guard {
            if player.empty() {
                return Err("No audio loaded".to_string());
            }
            meta.pause_requested = false;
            player.play();
            meta.status = PlaybackStatus::Playing;
            let gen = meta.generation;
            let pos = meta.position_secs;
            drop(meta);
            drop(player_guard);
            crate::session_log::debug("Audio", format!("play gen={} pos={:.1}s", gen, pos));
            Ok(self.get_state())
        } else {
            Err("No audio loaded".to_string())
        }
    }

    pub fn pause(&self) -> Result<AudioState, String> {
        let cancelled_crossfade = {
            let mut active_cf = self.active_crossfade.lock().unwrap();
            if let Some(cf) = active_cf.take() {
                cf.cancel.store(true, Ordering::Release);
                if let Some(ref old_player) = cf.outgoing_player {
                    old_player.pause();
                }
                true
            } else {
                false
            }
        };

        let player_guard = self.player.lock().unwrap();
        let mut meta = self.meta.lock().unwrap();
        if let Some(ref player) = *player_guard {
            let pos = player.get_pos().as_secs_f64();
            player.pause();
            if cancelled_crossfade || meta.is_crossfading {
                player.set_volume(meta.volume * meta.duck_factor);
            }
            if pos > 0.0 {
                meta.position_secs = meta.clamped_position(pos);
            }
            meta.pause_requested = true;
            meta.status = PlaybackStatus::Paused;
            meta.is_crossfading = false;
            let gen = meta.generation;
            let pos = meta.position_secs;
            drop(meta);
            drop(player_guard);
            crate::session_log::debug(
                "Audio",
                format!(
                    "pause gen={} pos={:.1}s cancelled_cf={}",
                    gen, pos, cancelled_crossfade
                ),
            );
            Ok(self.get_state())
        } else if meta.status == PlaybackStatus::Loading
            || meta.is_crossfading
            || !meta.url.is_empty()
        {
            meta.pause_requested = true;
            meta.status = PlaybackStatus::Paused;
            meta.is_crossfading = false;
            let gen = meta.generation;
            let pos = meta.position_secs;
            drop(meta);
            drop(player_guard);
            crate::session_log::debug(
                "Audio",
                format!(
                    "pause gen={} pos={:.1}s cancelled_cf={}",
                    gen, pos, cancelled_crossfade
                ),
            );
            Ok(self.get_state())
        } else {
            Err("No audio loaded".to_string())
        }
    }

    pub fn stop(&self) -> Result<AudioState, String> {
        self.cancel_queued_tracks();
        self.cancel_active_crossfade();

        {
            let mut player_guard = self.player.lock().unwrap();
            if let Some(old_player) = player_guard.take() {
                old_player.stop();
            }
        }
        {
            let mut active = self.active_source.lock().unwrap();
            if let Some(old_src) = active.take() {
                self.cancel_track_source_if_incomplete(
                    &old_src.url,
                    &old_src.input,
                    &old_src.cancel,
                );
            }
        }
        {
            let mut meta = self.meta.lock().unwrap();
            meta.generation = meta.generation.wrapping_add(1);
            meta.url.clear();
            meta.duration = 0.0;
            meta.status = PlaybackStatus::Idle;
            meta.position_secs = 0.0;
            meta.start_offset_secs = 0.0;
            meta.track_base_pos_secs = 0.0;
            meta.buffered_percent = 0.0;
            meta.is_crossfading = false;
            meta.pause_requested = false;
        }

        Ok(self.get_state())
    }

    pub fn seek(&self, position_secs: f64) -> Result<AudioState, String> {
        let (url, track_base_pos_secs, duration) = {
            let meta = self.meta.lock().unwrap();
            if meta.url.is_empty() {
                return Err("No audio loaded to seek".to_string());
            }
            (meta.url.clone(), meta.track_base_pos_secs, meta.duration)
        };

        let pos = clamp_seek_position(position_secs, duration);
        let seek_duration = Duration::from_secs_f64(track_base_pos_secs + pos);

        let player_opt = self.player.lock().unwrap().clone();
        if let Some(player) = player_opt {
            match player.try_seek(seek_duration) {
                Ok(_) => {
                    {
                        let mut meta = self.meta.lock().unwrap();
                        if meta.url == url {
                            meta.position_secs = pos;
                            meta.start_offset_secs = 0.0;
                        }
                    }
                    crate::session_log::info(
                        "Audio",
                        format!("seek try_seek ok pos={:.2}s/{:.1}s", pos, duration),
                    );
                    return Ok(self.get_state());
                }
                Err(e) => {
                    log::debug!("player.try_seek failed: {:?}, falling back to reload & skip", e);
                    crate::session_log::warn(
                        "Audio",
                        format!("seek try_seek failed ({:?}), reloading pos={:.2}s/{:.1}s", e, pos, duration),
                    );
                }
            }
        }

        if let Err(e) = self.seek_by_reload(&url, pos) {
            crate::session_log::error(
                "Audio",
                format!("seek reload err pos={:.2}s/{:.1}s: {}", pos, duration, e),
            );
            return Err(e);
        }
        crate::session_log::info(
            "Audio",
            format!("seek reload ok pos={:.2}s/{:.1}s", pos, duration),
        );
        Ok(self.get_state())
    }

    fn seek_by_reload(&self, url: &str, pos: f64) -> Result<(), String> {
        let _load_guard = self.load_lock.lock().unwrap();
        self.seek_by_reload_locked(url, pos)
    }

    fn seek_by_reload_locked(&self, url: &str, pos: f64) -> Result<(), String> {
        self.ensure_device_sink()?;
        self.cancel_active_crossfade();

        let (seek_gen, meta_duration) = {
            let meta = self.meta.lock().unwrap();
            (meta.generation, meta.duration)
        };
        let pos = clamp_seek_position(pos, meta_duration);

        let clone_opt = {
            let active = self.active_source.lock().unwrap();
            active
                .as_ref()
                .filter(|s| s.url == url)
                .and_then(|s| s.input.clone_handle().ok().map(|h| (h, s.duration)))
        };

        let (decode_handle, duration_secs) = if let Some((h, dur)) = clone_opt {
            (h, dur)
        } else {
            let (input, dur, cancel) =
                self.acquire_media_input(url, seek_gen, Arc::clone(&self.meta))?;
            if self.meta.lock().unwrap().generation != seek_gen {
                self.cancel_track_source_if_incomplete(url, &input, &cancel);
                return Ok(());
            }
            let h = input
                .clone_handle()
                .map_err(|e| format!("Failed to clone handle on seek: {}", e))?;
            let mut active = self.active_source.lock().unwrap();
            *active = Some(ActiveTrackSource {
                url: url.to_string(),
                input,
                duration: dur,
                cancel,
            });
            (h, dur)
        };

        let (current_volume, duck_factor, playback_rate) = {
            let meta = self.meta.lock().unwrap();
            if meta.generation != seek_gen {
                return Ok(());
            }
            (meta.volume, meta.duck_factor, meta.playback_rate)
        };

        let clamped_pos = clamp_seek_position(pos, duration_secs.max(meta_duration));
        let new_player_arc = self.build_configured_player(
            decode_handle,
            clamped_pos,
            current_volume * duck_factor,
            playback_rate,
            true,
            None,
        )?;

        let mut aborted = false;
        {
            let mut player_guard = self.player.lock().unwrap();
            let mut meta = self.meta.lock().unwrap();
            if meta.generation != seek_gen {
                aborted = true;
            } else {
                let should_play = meta.status == PlaybackStatus::Playing && !meta.pause_requested;
                if !should_play {
                    new_player_arc.pause();
                } else {
                    new_player_arc.play();
                }
                if let Some(old) = player_guard.take() {
                    old.stop();
                }
                *player_guard = Some(Arc::clone(&new_player_arc));
                meta.position_secs = clamped_pos;
                meta.start_offset_secs = clamped_pos;
                meta.track_base_pos_secs = 0.0;
                if duration_secs > 0.0 {
                    meta.duration = duration_secs;
                }
                meta.status = if should_play {
                    PlaybackStatus::Playing
                } else {
                    PlaybackStatus::Paused
                };
            }
        }

        if aborted {
            new_player_arc.stop();
        }

        Ok(())
    }

    pub fn set_volume(&self, volume: f32) -> Result<AudioState, String> {
        let clamped = volume.clamp(0.0, 3.0);
        self.visualizer.set_gain(clamped);
        let player_guard = self.player.lock().unwrap();
        let mut meta = self.meta.lock().unwrap();
        meta.volume = clamped;
        if let Some(ref player) = *player_guard {
            player.set_volume(clamped * meta.duck_factor);
        }
        drop(meta);
        drop(player_guard);
        Ok(self.get_state())
    }

    pub fn set_duck_factor(&self, factor: f32) -> Result<AudioState, String> {
        let clamped = factor.clamp(0.0, 1.0);
        let player_guard = self.player.lock().unwrap();
        let mut meta = self.meta.lock().unwrap();
        meta.duck_factor = clamped;
        if let Some(ref player) = *player_guard {
            player.set_volume(meta.volume * clamped);
        }
        drop(meta);
        drop(player_guard);
        Ok(self.get_state())
    }

    pub fn set_playback_rate(&self, rate: f32) -> Result<AudioState, String> {
        let clamped = rate.clamp(0.25, 4.0);
        let player_guard = self.player.lock().unwrap();
        if let Some(ref player) = *player_guard {
            player.set_speed(clamped);
        }
        let mut meta = self.meta.lock().unwrap();
        meta.playback_rate = clamped;
        drop(meta);
        drop(player_guard);
        Ok(self.get_state())
    }

    pub fn set_loop(&self, enabled: bool) -> Result<AudioState, String> {
        let mut meta = self.meta.lock().unwrap();
        meta.loop_enabled = enabled;
        drop(meta);
        Ok(self.get_state())
    }

    pub fn set_compressor_params(
        &self,
        enabled: Option<bool>,
        threshold_db: Option<f32>,
        knee_db: Option<f32>,
        ratio: Option<f32>,
        attack_secs: Option<f32>,
        release_secs: Option<f32>,
    ) -> Result<AudioState, String> {
        if let Some(en) = enabled {
            self.compressor_params.set_enabled(en);
        }
        self.compressor_params
            .set_params(threshold_db, knee_db, ratio, attack_secs, release_secs);
        Ok(self.get_state())
    }

    pub fn start_visualizer(&self, channel: Channel<Vec<u8>>) {
        self.visualizer.start(channel);
    }

    pub fn stop_visualizer(&self) {
        self.visualizer.stop();
    }

    pub fn list_output_devices(&self) -> Result<Vec<AudioOutputDeviceInfo>, String> {
        let host = rodio::cpal::default_host();
        let default_id = host
            .default_output_device()
            .and_then(|d| d.id().ok())
            .map(|id| id.to_string());
        let devices = host
            .output_devices()
            .map_err(|e| format!("Failed to enumerate output devices: {:?}", e))?;

        let mut list = Vec::new();
        for dev in devices {
            let raw_name = dev
                .description()
                .map(|d| d.name().to_string())
                .unwrap_or_else(|_| "Unknown Audio Device".to_string());
            let id = dev
                .id()
                .map(|id| id.to_string())
                .unwrap_or_else(|_| raw_name.clone());
            let is_default = default_id.as_deref() == Some(id.as_str());
            let clean_name = Self::clean_device_display_name(&raw_name);
            list.push(AudioOutputDeviceInfo {
                id,
                name: clean_name,
                is_default,
            });
        }
        Ok(list)
    }

    fn clean_device_display_name(raw_name: &str) -> String {
        #[cfg(target_os = "windows")]
        {
            let lower = raw_name.to_lowercase();
            let is_hp = lower.contains("headphone")
                || lower.contains("headset")
                || lower.contains("earphone")
                || lower.contains("наушники")
                || lower.contains("гарнитура")
                || lower.contains("airpods")
                || lower.contains("buds");
            crate::audio_session::windows_audio::format_clean_device_name(raw_name, is_hp)
        }
        #[cfg(not(target_os = "windows"))]
        {
            raw_name.to_string()
        }
    }

    pub fn is_using_default_device(&self) -> bool {
        self.selected_device_id.lock().unwrap().is_none()
    }

    pub fn has_active_sink(&self) -> bool {
        self.sink.lock().unwrap().is_some()
    }

    pub fn set_output_device(&self, device_id: Option<String>) -> Result<AudioState, String> {
        {
            let mut selected = self.selected_device_id.lock().unwrap();
            *selected = device_id.filter(|s| !s.trim().is_empty());
        }

        if self.has_active_sink() {
            self.recover_output_sink()?;
        }

        Ok(self.get_state())
    }

    pub fn recover_output_sink(&self) -> Result<AudioState, String> {
        let _load_guard = self.load_lock.lock().unwrap();
        crate::session_log::info("Audio", "recover_output_sink start");

        // Capture playback state directly from metadata (not get_state(), which may
        // transiently report Ended if player.empty() happened because the sink died).
        let (url, saved_pos, was_playing, should_restore) = {
            let player_guard = self.player.lock().unwrap();
            let meta = self.meta.lock().unwrap();
            let player_pos = player_guard
                .as_ref()
                .map(|p| p.get_pos().as_secs_f64())
                .unwrap_or(0.0);
            sink_recovery_snapshot(&meta, player_pos)
        };

        // Drop old player first, then old sink
        {
            let mut player_guard = self.player.lock().unwrap();
            if let Some(old_player) = player_guard.take() {
                old_player.stop();
            }
        }
        {
            let mut sink_guard = self.sink.lock().unwrap();
            *sink_guard = None;
        }
        self.sink_invalidated.store(false, Ordering::Release);

        let dev_id = self.selected_device_id.lock().unwrap().clone();
        let new_sink = match Self::open_sink_for_device(dev_id.as_deref(), Arc::clone(&self.sink_invalidated)) {
            Ok(s) => s,
            Err(e) => {
                crate::session_log::error("Audio", format!("recover_output_sink open err: {}", e));
                return Err(e);
            }
        };
        {
            let mut sink_guard = self.sink.lock().unwrap();
            *sink_guard = Some(new_sink);
        }

        if should_restore {
            if let Err(e) = self.seek_by_reload_locked(&url, saved_pos) {
                crate::session_log::error("Audio", format!("recover_output_sink restore err: {}", e));
                return Err(e);
            }
            if was_playing {
                let player_guard = self.player.lock().unwrap();
                let mut meta = self.meta.lock().unwrap();
                if let Some(ref p) = *player_guard {
                    if !p.empty() {
                        meta.pause_requested = false;
                        p.play();
                        meta.status = PlaybackStatus::Playing;
                    }
                }
            } else {
                let player_guard = self.player.lock().unwrap();
                let mut meta = self.meta.lock().unwrap();
                if let Some(ref p) = *player_guard {
                    p.pause();
                }
                meta.pause_requested = true;
                meta.status = PlaybackStatus::Paused;
            }
        }

        crate::session_log::info(
            "Audio",
            format!("recover_output_sink ok restore={} pos={:.1}s playing={}", should_restore, saved_pos, was_playing),
        );
        Ok(self.get_state())
    }

    /// Checks if a queued gapless track has started playing and promotes its metadata.
    /// Returns `true` if a gapless track transition occurred.
    fn check_gapless_transition(&self) -> bool {
        let mut queue = self.queued_tracks.lock().unwrap();
        let mut transitioned = false;

        while let Some(front) = queue.front() {
            if !front.started.load(Ordering::Acquire) {
                break;
            }
            let next_track = queue.pop_front().unwrap();
            transitioned = true;

            let player_pos = {
                let player_guard = self.player.lock().unwrap();
                player_guard
                    .as_ref()
                    .map(|p| p.get_pos().as_secs_f64())
                    .unwrap_or(0.0)
            };

            {
                let mut active = self.active_source.lock().unwrap();
                if let Some(old_src) = active.take() {
                    Self::cancel_source_if_incomplete(&old_src);
                }
                *active = Some(ActiveTrackSource {
                    url: next_track.url.clone(),
                    input: next_track.input,
                    duration: next_track.duration,
                    cancel: next_track.cancel,
                });
            }

            {
                let mut meta = self.meta.lock().unwrap();
                meta.url = next_track.url;
                meta.duration = next_track.duration;
                meta.generation = next_track.generation;
                meta.position_secs = 0.0;
                meta.start_offset_secs = 0.0;
                meta.track_base_pos_secs = player_pos;
                meta.buffered_percent = 100.0;
                meta.status = PlaybackStatus::Playing;
            }
        }

        transitioned
    }

    pub fn get_state(&self) -> AudioState {
        let player_guard = self.player.lock().unwrap();
        let meta = self.meta.lock().unwrap();
        let selected_device_id = self.selected_device_id.lock().unwrap().clone();

        let status = if meta.status == PlaybackStatus::Paused {
            PlaybackStatus::Paused
        } else if let Some(ref player) = *player_guard {
            if player.empty() && !meta.url.is_empty() && !meta.is_crossfading {
                PlaybackStatus::Ended
            } else if meta.status == PlaybackStatus::Loading {
                PlaybackStatus::Loading
            } else if player.is_paused() {
                PlaybackStatus::Paused
            } else {
                PlaybackStatus::Playing
            }
        } else if meta.status == PlaybackStatus::Loading {
            PlaybackStatus::Loading
        } else {
            meta.status
        };

        let current_time = if let Some(ref player) = *player_guard {
            if player.empty() && status == PlaybackStatus::Ended && meta.duration > 0.0 {
                meta.duration
            } else {
                let pos = player.get_pos().as_secs_f64();
                if pos > 0.0 {
                    meta.clamped_position(pos)
                } else {
                    meta.position_secs
                }
            }
        } else {
            meta.position_secs
        };

        let is_playing = if meta.status == PlaybackStatus::Paused
            || meta.status == PlaybackStatus::Loading
            || meta.status == PlaybackStatus::Idle
            || meta.status == PlaybackStatus::Error
        {
            false
        } else if let Some(ref player) = *player_guard {
            !player.is_paused() && !player.empty()
        } else {
            false
        };

        AudioState {
            status,
            current_time,
            duration: meta.duration,
            volume: meta.volume,
            is_playing,
            url: if meta.url.is_empty() {
                None
            } else {
                Some(meta.url.clone())
            },
            buffered_percent: meta.buffered_percent,
            generation: meta.generation,
            playback_rate: meta.playback_rate,
            loop_enabled: meta.loop_enabled,
            compressor_enabled: self.compressor_params.is_enabled(),
            output_device_id: selected_device_id,
        }
    }

    /// Advances position tracking, detects gapless transitions, and handles `loop_enabled`.
    /// Returns `true` if a gapless track transition occurred.
    pub fn tick_position(&self, delta_secs: f64) -> bool {
        let sink_invalidated = self.sink_invalidated.load(Ordering::Acquire);
        if sink_invalidated {
            let has_active_track = {
                let meta = self.meta.lock().unwrap();
                !meta.url.is_empty()
                    && (meta.status == PlaybackStatus::Playing
                        || meta.status == PlaybackStatus::Paused)
            };
            if has_active_track {
                let should_attempt = {
                    let mut last = self.last_sink_recovery_attempt.lock().unwrap();
                    let ready = last
                        .map(|t| t.elapsed() >= SINK_RECOVERY_COOLDOWN)
                        .unwrap_or(true);
                    if ready {
                        *last = Some(Instant::now());
                    }
                    ready
                };
                if should_attempt {
                    crate::session_log::warn("Audio", "tick_position sink invalidated, triggering recovery");
                    if let Err(e) = self.recover_output_sink() {
                        log::warn!("[AudioPlayer] Auto sink recovery failed: {}", e);
                    }
                }
                return false;
            }
        }

        let transitioned = self.check_gapless_transition();
        if transitioned {
            crate::session_log::info("Audio", "tick_position gapless transition promoted");
        }
        let has_valid_sink = !sink_invalidated && self.sink.lock().unwrap().is_some();

        let (should_loop, loop_url) = {
            let player_guard = self.player.lock().unwrap();
            let mut meta = self.meta.lock().unwrap();

            if let Some(ref player) = *player_guard {
                if meta.loop_enabled
                    && player.empty()
                    && !meta.url.is_empty()
                    && !meta.is_crossfading
                    && meta.status == PlaybackStatus::Playing
                {
                    (true, meta.url.clone())
                } else if player.empty()
                    && !meta.url.is_empty()
                    && !meta.is_crossfading
                    && meta.status == PlaybackStatus::Playing
                {
                    meta.status = PlaybackStatus::Ended;
                    if meta.duration > 0.0 {
                        meta.position_secs = meta.duration;
                    }
                    (false, String::new())
                } else {
                    if meta.status != PlaybackStatus::Paused
                        && meta.status != PlaybackStatus::Loading
                        && meta.status != PlaybackStatus::Idle
                        && !player.is_paused()
                        && !player.empty()
                    {
                        let pos = player.get_pos().as_secs_f64();
                        if pos > 0.0 {
                            meta.position_secs = meta.clamped_position(pos);
                        } else if has_valid_sink && !player.empty() {
                            meta.position_secs += delta_secs * (meta.playback_rate as f64);
                            if meta.duration > 0.0 && meta.position_secs > meta.duration {
                                meta.position_secs = meta.duration;
                            }
                        }
                    }
                    (false, String::new())
                }
            } else {
                (false, String::new())
            }
        };

        if should_loop {
            if let Err(e) = self.seek_by_reload(&loop_url, 0.0) {
                log::warn!("[AudioPlayer] Loop restart failed: {}", e);
            }
        }

        transitioned
    }

    fn probe_duration(input: &MediaInput) -> Option<f64> {
        let cloned = input.clone_handle().ok()?;
        let mss = MediaSourceStream::new(Box::new(cloned), Default::default());
        let hint = Hint::new();
        let format_opts = FormatOptions::default();
        let metadata_opts = MetadataOptions::default();

        let probed = symphonia::default::get_probe()
            .format(&hint, mss, &format_opts, &metadata_opts)
            .ok()?;

        let track = probed.format.default_track()?;
        let time_base = track.codec_params.time_base?;
        let n_frames = track.codec_params.n_frames?;
        let dur = time_base.calc_time(n_frames);
        Some(dur.seconds as f64 + dur.frac)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::buffer::SamplesBuffer;
    use std::num::NonZero;

    #[test]
    fn test_audio_state_defaults() {
        let player = AudioPlayer::new();
        let state = player.get_state();
        assert_eq!(state.status, PlaybackStatus::Idle);
        assert!(!state.is_playing);
        assert_eq!(state.current_time, 0.0);
        assert_eq!(state.volume, 1.0);
        assert_eq!(state.buffered_percent, 0.0);
        assert_eq!(state.generation, 0);
        assert_eq!(state.playback_rate, 1.0);
        assert!(!state.loop_enabled);
        assert!(!state.compressor_enabled);
    }

    #[test]
    fn test_audio_set_volume_and_rate_and_loop() {
        let player = AudioPlayer::new();
        let res = player.set_volume(0.65).unwrap();
        assert!((res.volume - 0.65).abs() < 0.001);
        assert_eq!(player.set_volume(4.5).unwrap().volume, 3.0);
        assert_eq!(player.set_volume(-0.5).unwrap().volume, 0.0);

        let rate = player.set_playback_rate(1.5).unwrap();
        assert!((rate.playback_rate - 1.5).abs() < 0.001);
        assert_eq!(player.set_playback_rate(10.0).unwrap().playback_rate, 4.0);
        assert_eq!(player.set_playback_rate(0.01).unwrap().playback_rate, 0.25);

        let looped = player.set_loop(true).unwrap();
        assert!(looped.loop_enabled);
    }

    #[test]
    fn test_audio_stop_resets_state() {
        let player = AudioPlayer::new();
        {
            let mut meta = player.meta.lock().unwrap();
            meta.url = "https://example.com/song.mp3".to_string();
            meta.status = PlaybackStatus::Playing;
            meta.position_secs = 42.0;
            meta.duration = 180.0;
            meta.buffered_percent = 90.0;
        }
        let state = player.stop().unwrap();
        assert_eq!(state.status, PlaybackStatus::Idle);
        assert!(state.url.is_none());
        assert_eq!(state.current_time, 0.0);
        assert_eq!(state.duration, 0.0);
        assert_eq!(state.buffered_percent, 0.0);
    }

    #[test]
    fn test_audio_seek_when_empty() {
        let player = AudioPlayer::new();
        assert!(player.seek(10.0).is_err());
    }

    #[test]
    fn test_audio_crossfade_invalid_url() {
        let player = AudioPlayer::new();
        assert!(player
            .crossfade("invalid://non-existent-url-12345", 2.0, None, None, None)
            .is_err());
    }

    #[test]
    fn test_calculate_crossfade_gains_matches_ts() {
        // Linear at midpoint
        let (out_l, in_l) = calculate_crossfade_gains(0.5, "linear", None, None);
        assert!((out_l - 0.5).abs() < 1e-5);
        assert!((in_l - 0.5).abs() < 1e-5);

        // Equal power at midpoint (~0.707)
        let (out_eq, in_eq) = calculate_crossfade_gains(0.5, "equalPower", Some(0.5), Some(0.707));
        assert!((out_eq - std::f32::consts::FRAC_1_SQRT_2).abs() < 0.002);
        assert!((in_eq - std::f32::consts::FRAC_1_SQRT_2).abs() < 0.002);

        // Custom tension (x=0.3, y=0.4): at t=0.3 both gains should equal 0.4
        let (out_c, in_c) = calculate_crossfade_gains(0.3, "custom", Some(0.3), Some(0.4));
        assert!((out_c - 0.4).abs() < 0.002);
        assert!((in_c - 0.4).abs() < 0.002);
    }

    #[test]
    fn test_track_boundary_source_sets_flag_on_first_sample() {
        let flag = Arc::new(AtomicBool::new(false));
        let src = SamplesBuffer::new(
            NonZero::new(2).unwrap(),
            NonZero::new(48000).unwrap(),
            vec![0.1f32, 0.2f32],
        );
        let mut boundary = TrackBoundarySource::new(src, Arc::clone(&flag));
        assert!(!flag.load(Ordering::Acquire));
        assert_eq!(boundary.next(), Some(0.1));
        assert!(flag.load(Ordering::Acquire));
        assert_eq!(boundary.next(), Some(0.2));
        assert_eq!(boundary.next(), None);
    }

    #[test]
    fn test_list_output_devices_returns_ok() {
        let player = AudioPlayer::new();
        let devices = player.list_output_devices();
        assert!(devices.is_ok());
    }

    #[test]
    fn test_pause_during_loading_sets_pause_requested_and_returns_paused() {
        let player = AudioPlayer::new();
        {
            let mut meta = player.meta.lock().unwrap();
            meta.url = "https://example.com/loading.mp3".to_string();
            meta.status = PlaybackStatus::Loading;
            meta.generation = 1;
            meta.pause_requested = false;
        }
        let state = player.pause().unwrap();
        assert_eq!(state.status, PlaybackStatus::Paused);
        assert!(!state.is_playing);
        assert!(player.meta.lock().unwrap().pause_requested);
    }

    #[test]
    fn test_pause_mid_crossfade_restores_target_volume() {
        let player = AudioPlayer::new();
        let (_mixer, _mixer_source) = rodio::mixer::mixer(
            NonZero::new(2).unwrap(),
            NonZero::new(48000).unwrap(),
        );
        let new_rodio_player = Arc::new(Player::connect_new(&_mixer));
        // Simulate mid-crossfade attenuated volume (e.g. 0.25 while target volume is 0.85)
        new_rodio_player.set_volume(0.25);

        let cf_cancel = Arc::new(AtomicBool::new(false));
        {
            let mut meta = player.meta.lock().unwrap();
            meta.url = "https://example.com/next.mp3".to_string();
            meta.status = PlaybackStatus::Playing;
            meta.volume = 0.85;
            meta.is_crossfading = true;
        }
        {
            *player.player.lock().unwrap() = Some(Arc::clone(&new_rodio_player));
            *player.active_crossfade.lock().unwrap() = Some(ActiveCrossfade {
                cancel: Arc::clone(&cf_cancel),
                outgoing_player: None,
                outgoing_url: None,
                outgoing_input: None,
                outgoing_source_cancel: None,
            });
        }

        let state = player.pause().unwrap();
        assert_eq!(state.status, PlaybackStatus::Paused);
        assert!(cf_cancel.load(Ordering::Acquire));
        assert!(!player.meta.lock().unwrap().is_crossfading);
        assert!((new_rodio_player.volume() - 0.85).abs() < 1e-5);
    }

    #[test]
    fn test_play_returns_err_when_player_is_none_even_if_loading() {
        let player = AudioPlayer::new();
        {
            let mut meta = player.meta.lock().unwrap();
            meta.url = "https://example.com/song.mp3".to_string();
            meta.status = PlaybackStatus::Loading;
        }
        assert!(player.play().is_err());

        {
            let mut meta = player.meta.lock().unwrap();
            meta.status = PlaybackStatus::Error;
        }
        assert!(player.play().is_err());
    }

    #[test]
    fn test_tick_position_does_not_mark_loading_as_ended() {
        let player = AudioPlayer::new();
        let (_mixer, _mixer_source) = rodio::mixer::mixer(
            NonZero::new(2).unwrap(),
            NonZero::new(48000).unwrap(),
        );
        let empty_player = Arc::new(Player::connect_new(&_mixer));
        {
            let mut meta = player.meta.lock().unwrap();
            meta.url = "https://example.com/loading.mp3".to_string();
            meta.status = PlaybackStatus::Loading;
        }
        *player.player.lock().unwrap() = Some(empty_player);

        let _ = player.tick_position(0.2);
        assert_eq!(player.meta.lock().unwrap().status, PlaybackStatus::Loading);
    }

    #[test]
    fn test_get_state_does_not_consume_gapless_transition() {
        let player = AudioPlayer::new();
        let started = Arc::new(AtomicBool::new(true));
        {
            let mut queue = player.queued_tracks.lock().unwrap();
            queue.push_back(QueuedTrack {
                url: "https://example.com/next.mp3".to_string(),
                duration: 180.0,
                started: Arc::clone(&started),
                generation: 2,
                input: MediaInput::Local {
                    reader: BufReader::new(
                        std::fs::File::open(std::env::current_exe().unwrap()).unwrap(),
                    ),
                    path: std::env::current_exe()
                        .unwrap()
                        .to_string_lossy()
                        .to_string(),
                },
                cancel: Arc::new(AtomicBool::new(false)),
            });
        }

        // get_state must NOT consume the queued gapless transition
        let _ = player.get_state();
        assert_eq!(player.queued_tracks.lock().unwrap().len(), 1);

        // tick_position MUST consume it and return true
        assert!(player.tick_position(0.2));
        assert_eq!(player.queued_tracks.lock().unwrap().len(), 0);
        assert_eq!(player.meta.lock().unwrap().url, "https://example.com/next.mp3");
    }

    #[test]
    fn test_load_source_invalid_url_sets_error_status() {
        let player = AudioPlayer::new();
        let res = player.load_source("invalid://does-not-exist-12345", true, None);
        assert!(res.is_err());
        assert_eq!(player.get_state().status, PlaybackStatus::Error);
        assert!(!player.get_state().is_playing);
    }

    #[test]
    fn test_clamp_crossfade_duration() {
        // Unconstrained (unknown durations)
        assert!((clamp_crossfade_duration(5.0, 0.0, 0.0) - 5.0).abs() < 1e-6);
        // Clamped by outgoing remaining time
        assert!((clamp_crossfade_duration(8.0, 3.0, 180.0) - 3.0).abs() < 1e-6);
        // Clamped by 40% of incoming duration
        assert!((clamp_crossfade_duration(8.0, 30.0, 10.0) - 4.0).abs() < 1e-6);
        // Minimum 0.1s floor
        assert!((clamp_crossfade_duration(0.0, 0.01, 0.05) - 0.1).abs() < 1e-6);
    }

    #[test]
    fn test_queue_gapless_noop_when_loop_enabled() {
        let player = AudioPlayer::new();
        player.set_loop(true).unwrap();
        let state = player.queue_gapless("invalid://should-not-open").unwrap();
        assert!(state.loop_enabled);
        assert!(player.queued_tracks.lock().unwrap().is_empty());
    }

    #[test]
    fn test_clamp_seek_position_bounds() {
        assert_eq!(clamp_seek_position(-5.0, 100.0), 0.0);
        assert_eq!(clamp_seek_position(42.0, 100.0), 42.0);
        assert_eq!(clamp_seek_position(100.0, 100.0), 99.5);
        assert_eq!(clamp_seek_position(150.0, 100.0), 99.5);
        assert_eq!(clamp_seek_position(0.4, 0.3), 0.0);
        // Unknown duration (0.0) does not cap positive seek positions
        assert_eq!(clamp_seek_position(123.0, 0.0), 123.0);
        assert_eq!(clamp_seek_position(-2.0, 0.0), 0.0);
    }

    #[test]
    fn test_get_state_empty_player_does_not_jump_to_duration_when_paused_or_loading() {
        let player = AudioPlayer::new();
        let (_mixer, _mixer_source) = rodio::mixer::mixer(
            NonZero::new(2).unwrap(),
            NonZero::new(48000).unwrap(),
        );
        let empty_player = Arc::new(Player::connect_new(&_mixer));
        *player.player.lock().unwrap() = Some(empty_player);

        // Paused with empty player must keep saved position_secs, NOT jump to duration
        {
            let mut meta = player.meta.lock().unwrap();
            meta.url = "https://example.com/song.mp3".to_string();
            meta.duration = 200.0;
            meta.position_secs = 45.0;
            meta.status = PlaybackStatus::Paused;
        }
        let paused_state = player.get_state();
        assert_eq!(paused_state.status, PlaybackStatus::Paused);
        assert_eq!(paused_state.current_time, 45.0);

        // Crossfading with empty player stays Loading/Playing, NOT jump to duration
        {
            let mut meta = player.meta.lock().unwrap();
            meta.status = PlaybackStatus::Loading;
            meta.is_crossfading = true;
        }
        let loading_state = player.get_state();
        assert_eq!(loading_state.status, PlaybackStatus::Loading);
        assert_eq!(loading_state.current_time, 45.0);

        // Ended with empty player SHOULD report duration
        {
            let mut meta = player.meta.lock().unwrap();
            meta.status = PlaybackStatus::Playing;
            meta.is_crossfading = false;
        }
        let ended_state = player.get_state();
        assert_eq!(ended_state.status, PlaybackStatus::Ended);
        assert_eq!(ended_state.current_time, 200.0);
    }

    #[test]
    fn test_sink_recovery_snapshot_restores_playing_and_paused_tracks() {
        let mut meta = PlaybackMetadata {
            url: "https://example.com/track.mp3".to_string(),
            duration: 180.0,
            volume: 1.0,
            duck_factor: 1.0,
            playback_rate: 1.0,
            loop_enabled: false,
            status: PlaybackStatus::Playing,
            position_secs: 60.0,
            start_offset_secs: 10.0,
            track_base_pos_secs: 0.0,
            buffered_percent: 100.0,
            generation: 1,
            is_crossfading: false,
            pause_requested: false,
        };

        let (url, saved_pos, was_playing, should_restore) = sink_recovery_snapshot(&meta, 25.0);
        assert_eq!(url, "https://example.com/track.mp3");
        assert_eq!(saved_pos, 35.0);
        assert!(was_playing);
        assert!(should_restore);

        meta.status = PlaybackStatus::Paused;
        let (_, saved_pos_fallback, was_playing_paused, should_restore_paused) =
            sink_recovery_snapshot(&meta, 0.0);
        assert_eq!(saved_pos_fallback, 60.0);
        assert!(!was_playing_paused);
        assert!(should_restore_paused);

        meta.status = PlaybackStatus::Ended;
        let (_, _, was_playing_ended, should_restore_ended) = sink_recovery_snapshot(&meta, 0.0);
        assert!(!was_playing_ended);
        assert!(!should_restore_ended);
    }
}
