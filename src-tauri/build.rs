fn main() {
    let commands = tauri_build::AppManifest::new().commands(&[
        "set_voice_hotkey",
        "set_tray_behavior",
        "get_desktop_runtime_status",
        "confirm_projection_desk",
        "enter_peripheral_mode",
        "expand_from_peripheral",
        "toggle_peripheral_strip",
        "get_peripheral_mode",
        "request_peripheral_state",
        "cycle_peripheral_posture",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("could not build Mattie application metadata");
}
