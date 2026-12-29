mod bridge_runtime;
mod peripheral;

use std::sync::{atomic::Ordering, Mutex};

use bridge_runtime::DesktopRuntime;
use serde::Serialize;
use tauri::{
    image::Image,
    menu::{MenuBuilder, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, EventTarget, Manager, RunEvent, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const WINDOW: &str = "main";
const VOICE_HOTKEY: &str = "Alt+Space";

#[derive(Default)]
struct VoiceHotkey(Mutex<Option<Shortcut>>);

impl VoiceHotkey {
    fn update(&self, app: &AppHandle, hotkey: Option<&str>) -> Result<(), String> {
        let next = hotkey
            .map(str::parse::<Shortcut>)
            .transpose()
            .map_err(|error| error.to_string())?;
        let mut current = self.0.lock().map_err(|error| error.to_string())?;
        if *current == next {
            return Ok(());
        }
        let manager = app.global_shortcut();
        if let Some(shortcut) = next {
            if shortcut.mods.is_empty() {
                return Err("Voice shortcut needs a modifier such as Alt, Ctrl or Shift.".into());
            }
            manager
                .register(shortcut)
                .map_err(|error| error.to_string())?;
        }
        if let Some(previous) = *current {
            if let Err(error) = manager.unregister(previous) {
                if let Some(shortcut) = next {
                    let _ = manager.unregister(shortcut);
                }
                return Err(error.to_string());
            }
        }
        *current = next;
        Ok(())
    }
}

#[tauri::command]
async fn set_voice_hotkey(app: AppHandle, hotkey: Option<String>) -> Result<(), String> {
    app.state::<VoiceHotkey>().update(&app, hotkey.as_deref())
}

#[tauri::command]
fn set_tray_behavior(app: AppHandle, minimize_to_tray: bool) {
    app.state::<DesktopRuntime>().minimize_to_tray.store(minimize_to_tray, Ordering::Relaxed);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeStatus {
    bridge: &'static str,
    bridge_port: u16,
    minimize_to_tray: bool,
}

#[tauri::command]
fn confirm_projection_desk(window: tauri::WebviewWindow, port: u16, nonce: String) -> bool {
    window.label() == WINDOW && window.state::<DesktopRuntime>().confirm_desk(port, &nonce)
}

#[tauri::command]
async fn get_desktop_runtime_status(app: AppHandle) -> Result<RuntimeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let runtime = app.state::<DesktopRuntime>();
        RuntimeStatus {
            bridge: runtime.status(),
            bridge_port: runtime.bridge_port,
            minimize_to_tray: runtime.minimize_to_tray.load(Ordering::Relaxed),
        }
    }).await.map_err(|error| error.to_string())
}

fn tray_action(app: &AppHandle, id: &str) -> tauri::Result<()> {
    if id == "quit" {
        app.exit(0);
        return Ok(());
    }
    if app.get_webview_window(WINDOW).is_none() {
        return Ok(());
    }

    match id {
        "show" => {
            peripheral::schedule(app, peripheral::Action::Expand, false);
            Ok(())
        }
        "peripheral" => {
            peripheral::schedule(app, peripheral::Action::Toggle, false);
            Ok(())
        }
        "voice" => {
            peripheral::schedule(app, peripheral::Action::Expand, true);
            Ok(())
        }
        "focus" => app.emit_to(EventTarget::webview_window(WINDOW), "mattie://focus-start", ()),
        "bridge-status" => {
            let owner = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let runtime = owner.state::<DesktopRuntime>();
                let state = match runtime.status() {
                    "managed" => "Bridge is running in this desktop session",
                    "external" => "An independent Mattie Bridge is running",
                    "starting" => "Mattie Bridge is starting",
                    _ => "Mattie Bridge is offline",
                };
                owner.dialog().message(format!("{state}.\n127.0.0.1:{}", runtime.bridge_port))
                    .title("Mattie Bridge").show(|_| {});
            });
            Ok(())
        }
        "compact" => app.emit_to(
            EventTarget::webview_window(WINDOW),
            "mattie://toggle-compact",
            (),
        ),
        "pin" => app.emit_to(
            EventTarget::webview_window(WINDOW),
            "mattie://toggle-pin",
            (),
        ),
        _ => Ok(()),
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    if *shortcut == peripheral::shortcut() {
                        peripheral::schedule(app, peripheral::Action::Toggle, false);
                    } else {
                        peripheral::schedule(app, peripheral::Action::Expand, true);
                    }
                })
                .build(),
        )
        .manage(VoiceHotkey::default())
        .manage(DesktopRuntime::default())
        .manage(peripheral::PeripheralMode::default())
        .invoke_handler(tauri::generate_handler![
            set_voice_hotkey,
            set_tray_behavior,
            get_desktop_runtime_status,
            confirm_projection_desk,
            peripheral::enter_peripheral_mode,
            peripheral::expand_from_peripheral,
            peripheral::toggle_peripheral_strip,
            peripheral::get_peripheral_mode,
            peripheral::request_peripheral_state,
            peripheral::cycle_peripheral_posture
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == peripheral::LABEL {
                    api.prevent_close();
                    peripheral::schedule(window.app_handle(), peripheral::Action::Expand, false);
                } else if window.label() == WINDOW {
                    if window.state::<DesktopRuntime>().minimize_to_tray.load(Ordering::Relaxed) {
                        match window.hide() {
                            Ok(()) => api.prevent_close(),
                            Err(error) => eprintln!("Mattie could not hide the window: {error}"),
                        }
                    } else if let Some(strip) = window.app_handle().get_webview_window(peripheral::LABEL) {
                        if let Err(error) = strip.destroy() {
                            eprintln!("Mattie could not close the peripheral strip: {error}");
                        }
                    }
                }
            }
        })
        .setup(|app| {
            if let Err(error) = app
                .state::<VoiceHotkey>()
                .update(app.handle(), Some(VOICE_HOTKEY))
            {
                eprintln!("Mattie could not bind {VOICE_HOTKEY}: {error}");
            }
            if let Err(error) = app.global_shortcut().register(peripheral::shortcut()) {
                eprintln!("Mattie could not bind Alt+Shift+M: {error}");
            }
            let peripheral_menu = MenuItem::with_id(app, "peripheral", "Switch to Peripheral Strip", true, None::<&str>)?;
            let menu = MenuBuilder::new(app)
                .text("show", "Open Mattie")
                .item(&peripheral_menu)
                .text("focus", "Start 25m Focus")
                .text("voice", "Voice Command (Alt+Space)")
                .text("bridge-status", "Bridge Status")
                .separator()
                .text("compact", "Toggle Compact Corner Mode")
                .text("pin", "Toggle Always on Top")
                .separator()
                .text("quit", "Quit Mattie")
                .build()?;
            app.manage(peripheral::PeripheralMenu(peripheral_menu));

            TrayIconBuilder::with_id("mattie")
                .icon(Image::from_bytes(include_bytes!("../icons/icon.png"))?)
                .menu(&menu)
                .tooltip("Mattie")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    if let Err(error) = tray_action(app, event.id().as_ref()) {
                        eprintln!("Mattie tray action failed: {error}");
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Err(error) = tray_action(tray.app_handle(), "show") {
                            eprintln!("Mattie window action failed: {error}");
                        }
                    }
                })
                .build(app)?;
            if let Err(error) = app.state::<DesktopRuntime>().start(app.handle()) {
                eprintln!("Mattie could not start the local bridge: {error}");
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not run Mattie");
    app.run(|app, event| {
        if matches!(event, RunEvent::ExitRequested { .. }) {
            peripheral::save_position(app);
        }
        if matches!(event, RunEvent::Exit) {
            app.state::<DesktopRuntime>().stop();
        }
    });
}
