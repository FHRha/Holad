fn main() {
    let payload_path = std::path::Path::new("payload.zip");
    if !payload_path.exists() {
        // Standard 22-byte End of Central Directory record for an empty ZIP
        const EMPTY_ZIP: [u8; 22] = [
            0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        ];
        let _ = std::fs::write(payload_path, &EMPTY_ZIP);
    }
    println!("cargo:rerun-if-changed=payload.zip");

    let out_dir = std::env::var_os("OUT_DIR").expect("OUT_DIR not set");
    let dest_icon = std::path::Path::new(&out_dir).join("favicon_dark.png");
    let local_icon = std::path::Path::new("../public/icons/favicon_dark.png");
    let fallback_icon = std::path::Path::new("../../client/public/icons/favicon_dark.png");
    println!("cargo:rerun-if-changed=../public/icons/favicon_dark.png");
    println!("cargo:rerun-if-changed=../../client/public/icons/favicon_dark.png");

    let source_icon = if local_icon.exists() {
        Some(local_icon)
    } else if fallback_icon.exists() {
        Some(fallback_icon)
    } else {
        None
    };

    if let Some(src) = source_icon {
        std::fs::copy(src, &dest_icon).expect("failed to copy installer icon to OUT_DIR");
    } else {
        std::fs::write(&dest_icon, &[]).expect("failed to write empty fallback icon to OUT_DIR");
    }

    tauri_build::build()
}
