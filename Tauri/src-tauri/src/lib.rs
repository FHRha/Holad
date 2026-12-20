mod taskbar;
mod audio_session;
mod updater;
mod discord_rpc;
pub mod audio;
pub mod media_controls;
pub mod connect_ws;
pub mod session_log;
use std::sync::Mutex;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::tray::{TrayIconBuilder, MouseButton, MouseButtonState, TrayIconEvent};
use tauri::Manager;
use tauri::State;
use tauri::Emitter;

struct AppConfig {
    close_to_tray: Mutex<bool>,
}

#[tauri::command]
fn sync_audio_session() {
    #[cfg(target_os = "windows")]
    audio_session::windows_audio::trigger_sync_burst();
}

#[tauri::command]
fn get_audio_output_device() -> Option<audio_session::NativeAudioDevice> {
    #[cfg(target_os = "windows")]
    {
        audio_session::windows_audio::get_default_audio_device()
    }
    #[cfg(target_os = "linux")]
    {
        audio_session::linux_audio::get_default_audio_device()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        None
    }
}

#[tauri::command]
fn is_autostart_launch() -> bool {
    std::env::args().any(|arg| arg == "--autostart")
}

#[tauri::command]
fn set_close_to_tray(config: State<'_, AppConfig>, enabled: bool) {
    if let Ok(mut guard) = config.close_to_tray.lock() {
        *guard = enabled;
    }
}

#[tauri::command]
fn quit_app() {
    std::process::exit(0);
}

#[tauri::command]
fn show_main_window(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.emit("window-visibility-change", true);
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
const WINDOW_WAVE_DARK: &[u8] = include_bytes!("../icons/window_wave_dark.png");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const WINDOW_WAVE_LIGHT: &[u8] = include_bytes!("../icons/window_wave_light.png");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const WINDOW_CASSETTE: &[u8] = include_bytes!("../icons/window_cassette.png");

#[cfg(not(any(target_os = "android", target_os = "ios")))]
const TRAY_WAVE_DARK: &[u8] = include_bytes!("../icons/tray_wave_dark.png");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const TRAY_WAVE_LIGHT: &[u8] = include_bytes!("../icons/tray_wave_light.png");
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const TRAY_CASSETTE: &[u8] = include_bytes!("../icons/tray_cassette.png");

#[tauri::command]
fn set_app_icon(app: tauri::AppHandle, icon: String) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let win_bytes = match icon.as_str() {
            "wave_light" => WINDOW_WAVE_LIGHT,
            "cassette" => WINDOW_CASSETTE,
            _ => WINDOW_WAVE_DARK,
        };
        let win_img = tauri::image::Image::from_bytes(win_bytes).map_err(|e| e.to_string())?;

        let tray_bytes = match icon.as_str() {
            "wave_light" => TRAY_WAVE_LIGHT,
            "cassette" => TRAY_CASSETTE,
            _ => TRAY_WAVE_DARK,
        };
        let tray_img = tauri::image::Image::from_bytes(tray_bytes).map_err(|e| e.to_string())?;

        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_icon(win_img.clone());
        }
        if let Some(window) = app.get_webview_window("tray_menu") {
            let _ = window.set_icon(win_img.clone());
        }
        if let Some(tray) = app.tray_by_id("main") {
            let _ = tray.set_icon(Some(tray_img));
        }

        #[cfg(target_os = "windows")]
        {
            audio_session::windows_audio::set_current_icon(&icon);
        }
    }

    Ok(())
}

#[tauri::command]
fn set_app_language(language: String) -> Result<(), String> {
    let normalized = if language.to_lowercase().starts_with("ru") {
        "ru"
    } else {
        "en"
    };

    #[cfg(target_os = "windows")]
    {
        use windows::core::w;
        use windows::Win32::System::Registry::{
            RegCreateKeyW, RegSetValueExW, RegCloseKey, HKEY_CURRENT_USER, REG_SZ, HKEY,
        };
        use std::os::windows::ffi::OsStrExt;

        unsafe {
            let mut hkey = HKEY::default();
            let subkey = w!(r"Software\Holad");
            let status = RegCreateKeyW(
                HKEY_CURRENT_USER,
                subkey,
                &mut hkey,
            );
            if status.is_err() {
                log::warn!("RegCreateKeyW failed: {:?}", status);
                return Err(format!("RegCreateKeyW failed: {:?}", status));
            }

            let val_name = w!("Language");
            let wide_val: Vec<u16> = std::ffi::OsStr::new(normalized)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let byte_slice = std::slice::from_raw_parts(
                wide_val.as_ptr() as *const u8,
                wide_val.len() * std::mem::size_of::<u16>(),
            );

            let set_status = RegSetValueExW(
                hkey,
                val_name,
                None,
                REG_SZ,
                Some(byte_slice),
            );
            let _ = RegCloseKey(hkey);

            if set_status.is_err() {
                log::warn!("RegSetValueExW failed: {:?}", set_status);
                return Err(format!("RegSetValueExW failed: {:?}", set_status));
            }

            // Also synchronize with HKCU\Software\Holad\Installer\Language
            let mut inst_hkey = HKEY::default();
            let inst_subkey = w!(r"Software\Holad\Installer");
            if RegCreateKeyW(HKEY_CURRENT_USER, inst_subkey, &mut inst_hkey).is_ok() {
                let _ = RegSetValueExW(
                    inst_hkey,
                    val_name,
                    None,
                    REG_SZ,
                    Some(byte_slice),
                );
                let _ = RegCloseKey(inst_hkey);
            }
        }
        log::info!("Stored application language '{}' to HKCU\\Software\\Holad and HKCU\\Software\\Holad\\Installer", normalized);
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = normalized;
    }

    Ok(())
}

#[tauri::command]
fn set_tray_menu_size(window: tauri::Window, width: f64, height: f64) {
    let scale_factor = window.scale_factor().unwrap_or(1.0);

    // Get current logical size and position (Wayland may not expose outer_position)
    if let (Ok(raw_size), Ok(raw_pos)) = (window.outer_size(), window.outer_position()) {
        let current_size = raw_size.to_logical::<f64>(scale_factor);
        let current_pos = raw_pos.to_logical::<f64>(scale_factor);

        // Calculate the current bottom-right corner coordinate
        let bottom_right_x = current_pos.x + current_size.width;
        let bottom_right_y = current_pos.y + current_size.height;

        // Set the new size
        let _ = window.set_size(tauri::LogicalSize::new(width, height));

        // Set the new position such that the bottom-right corner remains in the same spot
        let new_x = bottom_right_x - width;
        let new_y = bottom_right_y - height;

        let _ = window.set_position(tauri::LogicalPosition::new(new_x, new_y));
    } else {
        let _ = window.set_size(tauri::LogicalSize::new(width, height));
    }
}

pub(crate) fn resolve_music_download_dir(app: &tauri::AppHandle) -> String {
    #[cfg(target_os = "windows")]
    {
        use windows::core::w;
        use windows::Win32::System::Registry::{
            RegOpenKeyExW, RegQueryValueExW, RegCloseKey, HKEY_CURRENT_USER, KEY_READ, HKEY,
        };
        unsafe {
            for sub in [w!(r"Software\Holad"), w!(r"Software\Holad\Installer")] {
                let mut hkey = HKEY::default();
                if RegOpenKeyExW(HKEY_CURRENT_USER, sub, Some(0), KEY_READ, &mut hkey).is_ok() {
                    let mut buf = [0u16; 512];
                    let mut size = (buf.len() * std::mem::size_of::<u16>()) as u32;
                    let val_name = w!("MusicPath");
                    let status = RegQueryValueExW(
                        hkey,
                        val_name,
                        None,
                        None,
                        Some(buf.as_mut_ptr() as *mut u8),
                        Some(&mut size),
                    );
                    let _ = RegCloseKey(hkey);
                    if status.is_ok() && size > 2 {
                        let len = (size as usize / std::mem::size_of::<u16>()).saturating_sub(1);
                        let s = String::from_utf16_lossy(&buf[..len]);
                        let trimmed = s.trim();
                        if !trimmed.is_empty() {
                            return trimmed.to_string();
                        }
                    }
                }
            }
        }
    }

    #[cfg(target_os = "android")]
    {
        if let Ok(data_dir) = app.path().app_data_dir() {
            return data_dir.join("Holad").to_string_lossy().to_string();
        }
    }

    if let Ok(download_dir) = app.path().download_dir() {
        download_dir.join("Holad").to_string_lossy().to_string()
    } else {
        #[cfg(target_os = "windows")]
        {
            if let Ok(profile) = std::env::var("USERPROFILE") {
                std::path::PathBuf::from(profile)
                    .join("Downloads")
                    .join("Holad")
                    .to_string_lossy()
                    .to_string()
            } else {
                r"C:\Users\User\Downloads\Holad".to_string()
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            if let Ok(home) = std::env::var("HOME") {
                std::path::PathBuf::from(home)
                    .join("Downloads")
                    .join("Holad")
                    .to_string_lossy()
                    .to_string()
            } else {
                "/tmp/Holad".to_string()
            }
        }
    }
}

#[tauri::command]
fn get_music_download_dir(app: tauri::AppHandle) -> String {
    resolve_music_download_dir(&app)
}

pub(crate) fn normalize_path_for_check(path: &std::path::Path) -> Result<std::path::PathBuf, String> {
    use std::path::Component;

    if path.as_os_str().is_empty() || !path.is_absolute() {
        return Err("Path must be a non-empty absolute path".to_string());
    }
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("Path traversal ('..') is not allowed".to_string());
    }

    let mut existing = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name().map(|n| n.to_os_string()) else {
            return Err("Invalid path root".to_string());
        };
        tail.push(name);
        if !existing.pop() {
            return Err("Invalid path root".to_string());
        }
    }

    let mut canonical = existing.canonicalize().map_err(|e| e.to_string())?;
    for part in tail.into_iter().rev() {
        canonical.push(part);
    }
    Ok(canonical)
}

fn comparable_path(path: &std::path::Path) -> std::path::PathBuf {
    let s = path.to_string_lossy();
    #[cfg(target_os = "windows")]
    {
        let clean = s.strip_prefix(r"\\?\").unwrap_or(&s).to_lowercase();
        std::path::PathBuf::from(clean)
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::path::PathBuf::from(s.as_ref())
    }
}

pub(crate) fn is_path_within_any(
    normalized_target: &std::path::Path,
    allowed_bases: &[std::path::PathBuf],
) -> bool {
    let target_cmp = comparable_path(normalized_target);
    for base in allowed_bases {
        if let Ok(norm_base) = normalize_path_for_check(base) {
            if target_cmp.starts_with(comparable_path(&norm_base)) {
                return true;
            }
        }
    }
    false
}

pub(crate) fn is_os_system_path(normalized_path: &std::path::Path) -> bool {
    let cmp = comparable_path(normalized_path);

    #[cfg(target_os = "windows")]
    {
        let sys_dirs = [
            std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string()),
            std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string()),
            std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".to_string()),
            std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".to_string()),
        ];
        for dir in &sys_dirs {
            if cmp.starts_with(comparable_path(std::path::Path::new(dir))) {
                return true;
            }
        }
        false
    }

    #[cfg(not(target_os = "windows"))]
    {
        const UNIX_SYS_DIRS: &[&str] = &[
            "/System", "/Library", "/usr", "/bin", "/sbin", "/etc", "/var", "/boot", "/dev",
            "/proc", "/sys", "/root",
        ];
        UNIX_SYS_DIRS
            .iter()
            .any(|dir| cmp.starts_with(std::path::Path::new(dir)))
    }
}

fn validate_user_dir_path(
    app: &tauri::AppHandle,
    target: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    let normalized = normalize_path_for_check(target)?;
    if is_os_system_path(&normalized) {
        return Err("Access to system directory is restricted".to_string());
    }

    let mut allowed: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(d) = app.path().download_dir() {
        allowed.push(d);
    }
    if let Ok(d) = app.path().app_data_dir() {
        allowed.push(d);
    }
    if let Ok(d) = app.path().data_dir() {
        allowed.push(d);
    }
    if let Ok(d) = app.path().audio_dir() {
        allowed.push(d);
    }
    let configured = std::path::PathBuf::from(resolve_music_download_dir(app));
    if !configured.as_os_str().is_empty() {
        allowed.push(configured);
    }

    if !is_path_within_any(&normalized, &allowed) {
        return Err("Access denied: path is outside allowed directories".to_string());
    }

    Ok(normalized)
}

#[tauri::command]
fn set_music_download_dir(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Path cannot be empty".to_string());
    }

    let p = std::path::PathBuf::from(trimmed);
    validate_user_dir_path(&app, &p)?;

    if !p.exists() {
        std::fs::create_dir_all(&p).map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "windows")]
    {
        use windows::core::w;
        use windows::Win32::System::Registry::{
            RegCreateKeyW, RegSetValueExW, RegCloseKey, HKEY_CURRENT_USER, REG_SZ, HKEY,
        };
        use std::os::windows::ffi::OsStrExt;

        unsafe {
            let val_name = w!("MusicPath");
            let wide_val: Vec<u16> = std::ffi::OsStr::new(trimmed)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let byte_slice = std::slice::from_raw_parts(
                wide_val.as_ptr() as *const u8,
                wide_val.len() * std::mem::size_of::<u16>(),
            );

            for sub in [w!(r"Software\Holad"), w!(r"Software\Holad\Installer")] {
                let mut hkey = HKEY::default();
                if RegCreateKeyW(HKEY_CURRENT_USER, sub, &mut hkey).is_ok() {
                    let _ = RegSetValueExW(
                        hkey,
                        val_name,
                        None,
                        REG_SZ,
                        Some(byte_slice),
                    );
                    let _ = RegCloseKey(hkey);
                }
            }
        }
    }

    Ok(())
}

#[tauri::command]
fn open_downloads_folder(app: tauri::AppHandle, path: Option<String>) -> Result<(), String> {
    use std::path::PathBuf;

    // Resolve target directory
    let target_path = if let Some(ref p) = path {
        let trimmed = p.trim();
        if trimmed.is_empty() {
            let download_dir = app.path().download_dir().map_err(|e| e.to_string())?;
            download_dir.join("Holad")
        } else {
            PathBuf::from(trimmed)
        }
    } else {
        let download_dir = app.path().download_dir().map_err(|e| e.to_string())?;
        download_dir.join("Holad")
    };

    // Validate target path against allowed directories and OS system paths before creating it
    validate_user_dir_path(&app, &target_path)?;

    // Ensure directory exists if it's the default Holad folder
    if !target_path.exists() {
        std::fs::create_dir_all(&target_path).map_err(|e| e.to_string())?;
    }

    let canonical = target_path.canonicalize().map_err(|e| e.to_string())?;

    // Security check 1: Must be a directory (NEVER an executable or file)
    if !canonical.is_dir() {
        return Err("Forbidden: Specified path is not a directory".into());
    }

    // Security check 2: Prevent opening critical OS system directories
    if is_os_system_path(&canonical) {
        return Err("Access to system directory is restricted".into());
    }

    // Strip extended-length prefix on Windows (\\?\C:\...) so explorer.exe handles it reliably
    #[cfg(target_os = "windows")]
    {
        let canonical_str = canonical.to_string_lossy();
        let clean_path = canonical_str.strip_prefix(r"\\?\").unwrap_or(&canonical_str);
        std::process::Command::new("explorer")
            .arg(clean_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&canonical)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&canonical)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

static TRAY_MENU_SHOWN_AT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn current_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(target_os = "android")]
fn init_media_session_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("mediaSession")
        .setup(|_app, api| {
            #[cfg(target_os = "android")]
            {
                api.register_android_plugin("com.holad.app", "MediaSessionPlugin")?;
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
fn init_apk_updater_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("apkUpdater")
        .setup(|_app, api| {
            #[cfg(target_os = "android")]
            {
                api.register_android_plugin("com.holad.app", "ApkUpdaterPlugin")?;
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
fn init_storage_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("storage")
        .setup(|_app, api| {
            #[cfg(target_os = "android")]
            {
                api.register_android_plugin("com.holad.app", "StoragePlugin")?;
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_holad_app_MainActivity_initNdkContext(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    context: jni::objects::JObject,
) {
    static NDK_INIT: std::sync::Once = std::sync::Once::new();
    NDK_INIT.call_once(|| {
        if let Ok(vm) = env.get_java_vm() {
            let vm_ptr = vm.get_java_vm_pointer() as *mut std::ffi::c_void;
            if let Ok(global_context) = env.new_global_ref(context) {
                let ctx_ptr = global_context.as_raw() as *mut std::ffi::c_void;
                // Prevent dropping global ref
                std::mem::forget(global_context);
                unsafe {
                    ndk_context::initialize_android_context(vm_ptr, ctx_ptr);
                }
                log::info!("[Rust Audio] Successfully initialized ndk_context with JavaVM and Activity Context!");
            }
        }
    });
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn ensure_tray_menu_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(w) = app.get_webview_window("tray_menu") {
        return Some(w);
    }

    let builder = tauri::WebviewWindowBuilder::new(
        app,
        "tray_menu",
        tauri::WebviewUrl::App("/#tray".into()),
    )
    .title("Holad (Tray Menu)")
    .inner_size(320.0, 450.0)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .visible(false);

    #[cfg(target_os = "windows")]
    let builder = builder.background_color(tauri::window::Color(0, 0, 0, 0));

    match builder.build() {
        Ok(w) => Some(w),
        Err(e) => {
            log::error!("Failed to create tray_menu window: {:?}", e);
            None
        }
    }
}

#[cfg(target_os = "windows")]
fn force_foreground_window(window: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow,
    };

    if let Ok(hwnd_raw) = window.hwnd() {
        let hwnd = HWND(hwnd_raw.0 as _);
        unsafe {
            let fg_hwnd = GetForegroundWindow();
            let cur_tid = GetCurrentThreadId();
            let fg_tid = if !fg_hwnd.0.is_null() {
                GetWindowThreadProcessId(fg_hwnd, None)
            } else {
                0
            };
            let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(fg_tid, cur_tid, true).as_bool();
            let _ = SetForegroundWindow(hwnd);
            if attached {
                let _ = AttachThreadInput(fg_tid, cur_tid, false);
            }
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn toggle_main_window_visibility(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let is_visible = window.is_visible().unwrap_or(false);
        if is_visible {
            let _ = window.hide();
            let _ = window.emit("window-visibility-change", false);
        } else {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
            let _ = window.emit("window-visibility-change", true);
            #[cfg(target_os = "windows")]
            {
                unsafe { crate::taskbar::setup_taskbar_buttons(&window); }
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  #[allow(unused_mut)]
  let mut builder = tauri::Builder::default()
    .manage(AppConfig {
        close_to_tray: Mutex::new(true),
    })
    .manage(audio::AudioService::new())
    .manage(media_controls::DesktopMediaService::new())
    .manage(connect_ws::ConnectWsManager::new());

  #[cfg(target_os = "android")]
  {
      builder = builder
          .plugin(init_media_session_plugin())
          .plugin(init_apk_updater_plugin())
          .plugin(init_storage_plugin());
  }

  #[cfg(not(any(target_os = "android", target_os = "ios")))]
  let builder = builder
    .plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        Some(vec!["--autostart"]),
    ))
    .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }))
    .plugin(tauri_plugin_deep_link::init())
    .plugin(
        tauri_plugin_window_state::Builder::default()
            .with_denylist(&["tray_menu"])
            .build(),
    )
    .plugin(tauri_plugin_global_shortcut::Builder::new().build());

  builder
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_shell::init())
    .plugin(tauri_plugin_dialog::init())
    .invoke_handler(tauri::generate_handler![
        taskbar::update_taskbar_state,
        taskbar::init_taskbar_buttons,
        is_autostart_launch,
        set_close_to_tray,
        quit_app,
        show_main_window,
        set_tray_menu_size,
        set_app_icon,
        set_app_language,
        sync_audio_session,
        get_audio_output_device,
        open_downloads_folder,
        get_music_download_dir,
        set_music_download_dir,
        updater::download_and_install_update,
        updater::get_linux_package_type,
        discord_rpc::set_discord_rpc_enabled,
        discord_rpc::set_discord_client_id,
        discord_rpc::update_discord_activity,
        audio::audio_load,
        audio::audio_preload,
        audio::audio_queue_gapless,
        audio::audio_play,
        audio::audio_pause,
        audio::audio_stop,
        audio::audio_seek,
        audio::audio_set_volume,
        audio::audio_set_playback_rate,
        audio::audio_set_loop,
        audio::audio_set_compressor,
        audio::audio_start_visualizer,
        audio::audio_stop_visualizer,
        audio::audio_get_state,
        audio::audio_crossfade,
        audio::audio_list_output_devices,
        audio::audio_set_output_device,
        audio::audio_recover_output_sink,
        audio::download_file_to_path,
        media_controls::desktop_media_set_metadata,
        media_controls::desktop_media_set_state,
        connect_ws::connect_ws_connect,
        connect_ws::connect_ws_send,
        connect_ws::connect_ws_disconnect,
        connect_ws::audio_sync_native_queue,
        connect_ws::audio_set_transition_settings,
        connect_ws::audio_set_sleep_timer,
        session_log::app_get_session_logs,
        session_log::app_clear_session_logs,
        session_log::app_append_session_log,
        session_log::app_set_session_log_level,
        session_log::app_get_session_log_level,
        session_log::app_get_session_log_file_path
    ])
    .setup(|app| {
      if let Ok(log_dir) = app.path().app_cache_dir().or_else(|_| app.path().app_data_dir()) {
          session_log::init_log_file(log_dir.join("session.log"));
      }
      connect_ws::set_app_handle(app.handle().clone());
      discord_rpc::init();
      {
          let mut runtime_media_dirs = Vec::new();
          if let Ok(d) = app.path().app_data_dir() { runtime_media_dirs.push(d); }
          if let Ok(d) = app.path().app_cache_dir() { runtime_media_dirs.push(d); }
          if let Ok(d) = app.path().download_dir() { runtime_media_dirs.push(d); }
          if let Ok(d) = app.path().audio_dir() { runtime_media_dirs.push(d); }
          let music_dir = resolve_music_download_dir(app.handle());
          if !music_dir.is_empty() { runtime_media_dirs.push(std::path::PathBuf::from(music_dir)); }
          audio::stream::register_allowed_media_dirs(runtime_media_dirs);
      }
      if let Ok(cache_dir) = app.path().app_cache_dir() {
          if let Some(audio_service) = app.try_state::<audio::AudioService>() {
              audio_service.set_cache_dir(cache_dir.join("audio_cache"));
          }
      }
      let is_autostart = std::env::args().any(|arg| arg == "--autostart");
      
      #[cfg(any(target_os = "windows", target_os = "linux"))]
      {
          if let Some(main_window) = app.get_webview_window("main") {
              if let Some(service) = app.try_state::<media_controls::DesktopMediaService>() {
                  service.init(&app.handle().clone(), &main_window);
              }
          }
      }

      #[cfg(target_os = "windows")]
      {
          if let Some(window) = app.get_webview_window("main") {
              taskbar::init_taskbar(&window);
          }

          // Запуск легковесного фонового супервизора микшера громкости Windows
          audio_session::windows_audio::start_audio_session_supervisor();
          // Запуск монитора смены аудиоустройств и экстренной паузы при отключении наушников
          audio_session::windows_audio::start_audio_device_supervisor(app.handle().clone());
      }

      #[cfg(target_os = "linux")]
      {
          audio_session::linux_audio::start_audio_device_supervisor(app.handle().clone());
      }

      if let Some(window) = app.get_webview_window("main") {
          if !is_autostart {
              let _ = window.show();
          }
      }

      #[cfg(not(any(target_os = "android", target_os = "ios")))]
      {
          let initial_tray_icon = tauri::image::Image::from_bytes(TRAY_WAVE_DARK)
              .ok()
              .or_else(|| app.default_window_icon().cloned());

          let _tray_menu_prewarm = ensure_tray_menu_window(app.handle());

          let mut tray_builder = TrayIconBuilder::with_id("main");
          if let Some(icon) = initial_tray_icon {
              tray_builder = tray_builder.icon(icon);
          }

          #[cfg(target_os = "linux")]
          {
              use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};

              let show_hide_item = MenuItem::with_id(app, "tray_show_hide", "Show / Hide Window", true, None::<&str>)?;
              let play_pause_item = MenuItem::with_id(app, "tray_play_pause", "Play / Pause", true, None::<&str>)?;
              let next_track_item = MenuItem::with_id(app, "tray_next_track", "Next Track", true, None::<&str>)?;
              let separator = PredefinedMenuItem::separator(app)?;
              let quit_item = MenuItem::with_id(app, "tray_quit", "Quit", true, None::<&str>)?;
              let menu = Menu::with_items(
                  app,
                  &[&show_hide_item, &play_pause_item, &next_track_item, &separator, &quit_item],
              )?;

              tray_builder = tray_builder
                  .menu(&menu)
                  .on_menu_event(|app, event| match event.id().as_ref() {
                      "tray_show_hide" => toggle_main_window_visibility(app),
                      "tray_play_pause" => {
                          let _ = app.emit("mediaAction", serde_json::json!({ "action": "toggle" }));
                      }
                      "tray_next_track" => {
                          let _ = app.emit("mediaAction", serde_json::json!({ "action": "nexttrack" }));
                      }
                      "tray_quit" => app.exit(0),
                      _ => {}
                  });
          }

          let _tray = tray_builder
              .on_tray_icon_event(|tray, event| match event {
                  TrayIconEvent::Click {
                      button: MouseButton::Right,
                      button_state: MouseButtonState::Up,
                      position: _position,
                      ..
                  } => {
                      let app = tray.app_handle();
                      let Some(window) = ensure_tray_menu_window(app) else {
                          return;
                      };

                      let is_visible = window.is_visible().unwrap_or(false);
                      if is_visible {
                          let _ = window.hide();
                      } else {
                          let _ = window.set_shadow(false);
                          let size = window.outer_size().unwrap_or(tauri::PhysicalSize::new(320, 450));
                          
                          #[cfg(target_os = "windows")]
                          let cursor_pos = {
                              use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
                              use windows::Win32::Foundation::POINT;
                              let mut point = POINT::default();
                              unsafe {
                                  let _ = GetCursorPos(&mut point);
                              }
                              tauri::PhysicalPosition::new(point.x as f64, point.y as f64)
                          };
                          #[cfg(not(target_os = "windows"))]
                          let cursor_pos = window.cursor_position().unwrap_or(_position);
                          
                          let scale_factor = window.scale_factor().unwrap_or(1.0);
                          let logical_pos = cursor_pos.to_logical::<f64>(scale_factor);
                          let logical_size = size.to_logical::<f64>(scale_factor);
                          
                          let logical_x = logical_pos.x;
                          let logical_y = logical_pos.y;
                          
                          // Position menu such that it stays on screen relative to cursor
                          let win_x = if logical_x > logical_size.width { logical_x - logical_size.width } else { logical_x };
                          let win_y = if logical_y > logical_size.height { logical_y - logical_size.height } else { logical_y + 10.0 };
                          
                          let _ = window.set_position(tauri::LogicalPosition::new(win_x, win_y));
                          TRAY_MENU_SHOWN_AT.store(current_millis(), std::sync::atomic::Ordering::SeqCst);
                          let _ = window.show();
                          #[cfg(target_os = "windows")]
                          force_foreground_window(&window);
                          let _ = window.set_focus();
                          let _ = window.emit("request-tray-sync", ());
                      }
                  }
                  TrayIconEvent::Click {
                      button: MouseButton::Left,
                      button_state: MouseButtonState::Up,
                      ..
                  } => {
                      toggle_main_window_visibility(tray.app_handle());
                  }
                  _ => {}
              })
              .build(app)?;
      }
      
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .on_window_event(|window, event| {
        match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if window.label() == "main" {
                    let config = window.state::<AppConfig>();
                    let close_to_tray = config.close_to_tray.lock().map(|g| *g).unwrap_or(true);
                    if close_to_tray {
                        let _ = window.hide();
                        let _ = window.emit("window-visibility-change", false);
                        api.prevent_close();
                    } else {
                        // Exit the entire app, closing tray icon and child windows
                        let app = window.app_handle();
                        app.exit(0);
                    }
                }
            }
            tauri::WindowEvent::Focused(false) if window.label() == "tray_menu" => {
                let now = current_millis();
                let shown_at = TRAY_MENU_SHOWN_AT.load(std::sync::atomic::Ordering::SeqCst);
                if now.saturating_sub(shown_at) > 150 {
                    let _ = window.hide();
                }
            }
            _ => {}
        }
    })
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
