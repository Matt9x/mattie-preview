use std::{
    env, fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

use serde::{Deserialize, Serialize};
use tauri::{
    menu::MenuItem, AppHandle, Emitter, EventTarget, Manager, Monitor, PhysicalPosition,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

const MAIN: &str = "main";
pub const LABEL: &str = "peripheral";
const WIDTH: f64 = 264.0;
const HEIGHT: f64 = 52.0;
const EDGE_INSET: f64 = 16.0;

#[derive(Default)]
pub struct PeripheralMode {
    active: AtomicBool,
    strip_ready: AtomicBool,
    transition: Mutex<()>,
}

pub struct PeripheralMenu(pub MenuItem<Wry>);

#[derive(Clone, Copy)]
pub enum Action {
    Enter,
    Expand,
    Toggle,
}

#[derive(Deserialize, Serialize)]
struct SavedPosition {
    x: i32,
    y: i32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeripheralStatus {
    active: bool,
    strip_ready: bool,
}

pub fn shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyM)
}

fn position_file(app: &AppHandle) -> Option<PathBuf> {
    let directory = env::var_os("MATTIE_DATA_DIR")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| app.path().app_config_dir().ok())?;
    Some(directory.join("peripheral-position.json"))
}

pub fn save_position(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let Ok(physical) = window.outer_position() else {
        return;
    };
    let Some(file) = position_file(app) else {
        return;
    };
    let Some(directory) = file.parent() else {
        return;
    };
    let position = SavedPosition {
        x: physical.x,
        y: physical.y,
    };
    let temporary = file.with_extension("tmp");
    let result = fs::create_dir_all(directory)
        .and_then(|()| fs::write(&temporary, serde_json::to_vec(&position)?))
        .and_then(|()| fs::rename(&temporary, &file));
    if let Err(error) = result {
        eprintln!("Mattie could not remember the peripheral position: {error}");
    }
}

fn monitor_contains(monitor: &Monitor, position: &SavedPosition) -> bool {
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let x = i64::from(position.x);
    let y = i64::from(position.y);
    let left = i64::from(area.position.x);
    let top = i64::from(area.position.y);
    x >= left
        && y >= top
        && x + (WIDTH * scale).ceil() as i64 <= left + i64::from(area.size.width)
        && y + (HEIGHT * scale).ceil() as i64 <= top + i64::from(area.size.height)
}

fn start_position(app: &AppHandle, main: &WebviewWindow) -> Option<PhysicalPosition<i32>> {
    if let Some(saved) = position_file(app)
        .and_then(|file| fs::read(file).ok())
        .and_then(|bytes| serde_json::from_slice::<SavedPosition>(&bytes).ok())
    {
        if main
            .available_monitors()
            .ok()?
            .iter()
            .any(|monitor| monitor_contains(monitor, &saved))
        {
            return Some(PhysicalPosition::new(saved.x, saved.y));
        }
    }
    let monitor = main
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| main.primary_monitor().ok().flatten())?;
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let offset = |dimension: u32, strip: f64| {
        (f64::from(dimension) - (strip + EDGE_INSET) * scale)
            .max(0.0)
            .round() as i32
    };
    Some(PhysicalPosition::new(
        area.position
            .x
            .saturating_add(offset(area.size.width, WIDTH)),
        area.position
            .y
            .saturating_add(offset(area.size.height, HEIGHT)),
    ))
}

fn strip_window(app: &AppHandle, main: &WebviewWindow) -> tauri::Result<WebviewWindow> {
    if let Some(window) = app.get_webview_window(LABEL) {
        return Ok(window);
    }
    app.state::<PeripheralMode>()
        .strip_ready
        .store(false, Ordering::SeqCst);
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("peripheral.html".into()))
        .title("Mattie Peripheral Strip")
        .inner_size(WIDTH, HEIGHT)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focused(false)
        .visible(false)
        .build()?;
    if let Some(position) = start_position(app, main) {
        let _ = window.set_position(position);
    }
    Ok(window)
}

fn publish_mode(app: &AppHandle, mode: &PeripheralMode, active: bool) {
    mode.active.store(active, Ordering::SeqCst);
    let _ = app.emit_to(
        EventTarget::webview_window(MAIN),
        "mattie://stage-hibernated",
        active,
    );
    if let Some(menu) = app.try_state::<PeripheralMenu>() {
        let label = if active {
            "Open Full 3D Desk"
        } else {
            "Switch to Peripheral Strip"
        };
        let _ = menu.0.set_text(label);
    }
}

fn apply_mode(app: &AppHandle, action: Action) -> Result<(), String> {
    let mode = app.state::<PeripheralMode>();
    let _transition = mode.transition.lock().map_err(|error| error.to_string())?;
    let active = mode.active.load(Ordering::SeqCst);
    let enter = match action {
        Action::Enter => true,
        Action::Expand => false,
        Action::Toggle => !active,
    };
    let main = app
        .get_webview_window(MAIN)
        .ok_or("The full Mattie desk is unavailable.")?;
    let report = |error: tauri::Error| error.to_string();
    if enter {
        if active {
            return Ok(());
        }
        let peripheral = strip_window(app, &main).map_err(report)?;
        peripheral.show().map_err(report)?;
        publish_mode(app, &mode, true);
        if let Err(error) = main.hide() {
            let _ = peripheral.hide();
            publish_mode(app, &mode, false);
            return Err(error.to_string());
        }
    } else {
        main.show().map_err(report)?;
        main.unminimize().map_err(report)?;
        if active {
            save_position(app);
            if let Some(peripheral) = app.get_webview_window(LABEL) {
                peripheral.hide().map_err(report)?;
            }
            publish_mode(app, &mode, false);
        }
        main.set_focus().map_err(report)?;
    }
    Ok(())
}

async fn change_mode(app: AppHandle, action: Action) -> Result<(), String> {
    // WebView2 must create secondary windows outside synchronous window callbacks.
    tauri::async_runtime::spawn_blocking(move || apply_mode(&app, action))
        .await
        .map_err(|error| error.to_string())?
}

pub fn schedule(app: &AppHandle, action: Action, voice: bool) {
    let owner = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = change_mode(owner.clone(), action).await.and_then(|()| {
            if voice {
                owner
                    .emit_to(
                        EventTarget::webview_window(MAIN),
                        "mattie://voice-toggle",
                        (),
                    )
                    .map_err(|error| error.to_string())?;
            }
            Ok(())
        });
        if let Err(error) = result {
            eprintln!("Mattie could not switch desk modes: {error}");
        }
    });
}

#[tauri::command]
pub async fn enter_peripheral_mode(app: AppHandle) -> Result<(), String> {
    change_mode(app, Action::Enter).await
}

#[tauri::command]
pub async fn expand_from_peripheral(app: AppHandle) -> Result<(), String> {
    change_mode(app, Action::Expand).await
}

#[tauri::command]
pub async fn toggle_peripheral_strip(app: AppHandle) -> Result<(), String> {
    change_mode(app, Action::Toggle).await
}

#[tauri::command]
pub fn get_peripheral_mode(app: AppHandle) -> PeripheralStatus {
    let mode = app.state::<PeripheralMode>();
    PeripheralStatus {
        active: mode.active.load(Ordering::SeqCst),
        strip_ready: mode.strip_ready.load(Ordering::SeqCst),
    }
}

#[tauri::command]
pub fn request_peripheral_state(app: AppHandle) -> Result<(), String> {
    app.state::<PeripheralMode>()
        .strip_ready
        .store(true, Ordering::SeqCst);
    app.emit_to(
        EventTarget::webview_window(MAIN),
        "mattie://peripheral-ready",
        (),
    )
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn cycle_peripheral_posture(app: AppHandle) -> Result<(), String> {
    app.emit_to(
        EventTarget::webview_window(MAIN),
        "mattie://peripheral-cycle",
        (),
    )
    .map_err(|error| error.to_string())
}
