#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! aiti-desktop-widget — a business-agnostic desktop widget shell.
//!
//! Loads an http(s) page into a frameless transparent always-on-top window and exposes a
//! tiny JSONL control channel on stdin plus JSONL events on stdout. It knows nothing about
//! captions, icons or pets: the caller provides the page (and its own data channel, e.g. SSE).
//!
//! CLI / runtime config: see `docs/aiti-desktop-widget-overlay-shell-plan.md`.
//! Build: `cargo build --release` (or `npx tauri build` when bundling).

mod app_launch;
mod app_manifest;
mod display;
mod geometry;
mod lang;
mod local_server;
mod open_file;

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, LogicalUnit, Manager, PhysicalPosition, PixelUnit,
    Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowSizeConstraints,
};

const DEFAULT_WIDTH: f64 = 800.0;
const DEFAULT_HEIGHT: f64 = 120.0;

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct WindowCfg {
    width: f64,
    height: f64,
    x: Option<f64>,
    y: Option<f64>,
    title: String,
    decorations: bool,
    transparent: bool,
    always_on_top: bool,
    skip_taskbar: bool,
    focusable: bool,
    shadow: bool,
    resizable: bool,
    click_through: bool,
    draggable: bool,
    drag_region: String,
    all_workspaces: bool,
    zoom: f64,
    /// Monitor index, name or `primary`; `--x/--y` are then relative to it.
    display: Option<String>,
    /// Center the window on the selected (or primary) monitor.
    center: bool,
}

impl Default for WindowCfg {
    fn default() -> Self {
        Self {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            x: None,
            y: None,
            title: "aiti-desktop-widget".to_string(),
            // Frameless by creation: runtime set_decorations is not honored by every WM.
            decorations: false,
            transparent: true,
            always_on_top: true,
            skip_taskbar: true,
            focusable: false,
            shadow: false,
            resizable: false,
            click_through: false,
            draggable: false,
            drag_region: String::new(),
            // A desktop widget should stay visible when the user switches Spaces (macOS).
            all_workspaces: true,
            zoom: 1.0,
            display: None,
            center: false,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Config {
    schema: u32,
    url: String,
    /// Local HTML entry point; served over a loopback origin (mutually exclusive with `url`).
    html: String,
    /// Static root for `html` (default: the HTML file's directory).
    root: String,
    allow_remote: bool,
    /// Window/taskbar icon (png or ico); empty = the embedded default icon.
    icon: String,
    /// Create a system tray icon with a Show/Hide/Quit menu.
    tray: bool,
    /// Hide instead of exiting when the window is closed (restore from the tray).
    close_to_tray: bool,
    /// Remember and restore the window geometry across runs.
    persist_geometry: bool,
    /// Geometry state file (default: the app config dir's geometry.json).
    state_file: String,
    /// app.json: run the launcher it names and show its UI (entry-point mode).
    app: String,
    /// Local file to open in a local pi-web instance (`*.ppt.html` / `scene.json`).
    open_file: String,
    /// The launcher UI's URL when the launcher runs OUTSIDE the app-launch flow
    /// (it spawned this shell instead of the other way around): stdin navigates
    /// to an instance then re-inject the way-back-to-launcher button.
    #[serde(default)]
    launcher_url: String,
    window: WindowCfg,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            launcher_url: String::new(),
            schema: 1,
            url: String::new(),
            html: String::new(),
            root: String::new(),
            allow_remote: false,
            icon: String::new(),
            tray: false,
            close_to_tray: false,
            persist_geometry: false,
            state_file: String::new(),
            app: String::new(),
            open_file: String::new(),
            window: WindowCfg::default(),
        }
    }
}

fn die(msg: &str) -> ! {
    eprintln!("aiti-desktop-widget: {msg}");
    std::process::exit(2);
}

/// The launcher's home URL, kept in app state so a page can ask to go home
/// (`app_home`) without ever being handed the address.
struct AppHome(Arc<Mutex<Option<String>>>);

/// The launcher URL with an optional fragment. The address stays in the shell:
/// a page can only choose a hash (`app_home({ hash: "#instances" })`).
fn home_target(home: &str, hash: Option<&str>) -> Result<Url, String> {
    let mut url = Url::parse(home).map_err(|e| e.to_string())?;
    if let Some(fragment) = hash {
        let fragment = fragment.trim().trim_start_matches('#');
        if !fragment.is_empty() {
            url.set_fragment(Some(fragment));
        }
    }
    Ok(url)
}

#[tauri::command]
fn app_home(
    window: tauri::WebviewWindow,
    home: tauri::State<'_, AppHome>,
    hash: Option<String>,
) -> Result<(), String> {
    let target = home
        .0
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
        .ok_or_else(|| "no launcher home".to_string())?;
    let url = home_target(&target, hash.as_deref())?;
    window.navigate(url).map_err(|e| e.to_string())?;
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

#[cfg(test)]
mod home_tests {
    use super::*;

    #[test]
    fn home_target_keeps_the_address_and_only_applies_a_hash() {
        assert_eq!(
            home_target("http://127.0.0.1:1/t/tok/", None)
                .unwrap()
                .as_str(),
            "http://127.0.0.1:1/t/tok/"
        );
        assert_eq!(
            home_target("http://127.0.0.1:1/t/tok/", Some("#instances"))
                .unwrap()
                .as_str(),
            "http://127.0.0.1:1/t/tok/#instances"
        );
        assert_eq!(
            home_target("http://127.0.0.1:1/t/tok/?x=1", Some("settings"))
                .unwrap()
                .as_str(),
            "http://127.0.0.1:1/t/tok/?x=1#settings"
        );
        assert_eq!(
            home_target("http://127.0.0.1:1/t/tok/#old", Some("  "))
                .unwrap()
                .as_str(),
            "http://127.0.0.1:1/t/tok/#old",
            "an empty hash keeps the manifest URL untouched"
        );
        assert!(home_target("not a url", None).is_err());
    }
}

fn emit(value: Value) {
    let line = serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_string());
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

/// Emit for other modules (app launcher navigation events).
pub(crate) fn emit_value(value: Value) {
    emit(value);
}

/// Forward a line of a child process's output to the shell's own stdout.
pub(crate) fn emit_line(line: &str) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

fn parse_bool(s: &str) -> Option<bool> {
    match s.to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

fn need_f64(key: &str, value: &str) -> f64 {
    value
        .parse()
        .unwrap_or_else(|_| die(&format!("--{key} expects a number, got {value:?}")))
}

fn need_bool(key: &str, value: &str) -> bool {
    parse_bool(value).unwrap_or_else(|| die(&format!("--{key} expects true/false, got {value:?}")))
}

fn is_local_host(url: &Url) -> bool {
    // `host_str()` keeps the brackets on an IPv6 literal (`[::1]`).
    let host = url
        .host_str()
        .map(|host| host.trim_start_matches('[').trim_end_matches(']'));
    matches!(host, Some("localhost") | Some("127.0.0.1") | Some("::1"))
}

fn allowed_url(raw: &str, allow_remote: bool) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|e| format!("invalid url {raw:?}: {e}"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(format!("url must use http(s): {raw}"));
    }
    if !allow_remote && !is_local_host(&url) {
        return Err(format!(
            "url host is not localhost ({raw}); pass --allow-remote true to allow it"
        ));
    }
    Ok(url)
}

fn merge(base: &mut Value, patch: Value) {
    match (base, patch) {
        (Value::Object(base), Value::Object(patch)) => {
            for (key, value) in patch {
                match base.get_mut(&key) {
                    Some(slot) => merge(slot, value),
                    None => {
                        base.insert(key, value);
                    }
                }
            }
        }
        (base, patch) => *base = patch,
    }
}

fn apply_cli(cfg: &mut Config, key: &str, value: &str) {
    let win = &mut cfg.window;
    match key {
        "url" => cfg.url = value.to_string(),
        "launcher-url" => cfg.launcher_url = value.to_string(),
        "html" => cfg.html = value.to_string(),
        "root" => cfg.root = value.to_string(),
        "title" => win.title = value.to_string(),
        "width" => win.width = need_f64(key, value),
        "height" => win.height = need_f64(key, value),
        "x" => win.x = Some(need_f64(key, value)),
        "y" => win.y = Some(need_f64(key, value)),
        "zoom" => win.zoom = need_f64(key, value),
        "display" => win.display = Some(value.to_string()),
        "center" => win.center = need_bool(key, value),
        "decorations" => win.decorations = need_bool(key, value),
        "transparent" => win.transparent = need_bool(key, value),
        "always-on-top" => win.always_on_top = need_bool(key, value),
        "skip-taskbar" => win.skip_taskbar = need_bool(key, value),
        "focusable" => win.focusable = need_bool(key, value),
        "shadow" => win.shadow = need_bool(key, value),
        "resizable" => win.resizable = need_bool(key, value),
        "click-through" => win.click_through = need_bool(key, value),
        "draggable" => win.draggable = need_bool(key, value),
        "drag-region" => win.drag_region = value.to_string(),
        "all-workspaces" => win.all_workspaces = need_bool(key, value),
        "allow-remote" => cfg.allow_remote = need_bool(key, value),
        "icon" => cfg.icon = value.to_string(),
        "tray" => cfg.tray = need_bool(key, value),
        "close-to-tray" => cfg.close_to_tray = need_bool(key, value),
        "persist-geometry" => cfg.persist_geometry = need_bool(key, value),
        "state-file" => cfg.state_file = value.to_string(),
        "app" => cfg.app = value.to_string(),
        "open-file" => cfg.open_file = value.to_string(),
        other => die(&format!("unknown option --{other}")),
    }
}

/// The window preset of the entry-point mode (`--app`): a normal application
/// window. Overlay widget defaults are kept for every other invocation.
fn app_window_defaults(cfg: &mut Config, explicit: &dyn Fn(&str) -> bool) {
    let win = &mut cfg.window;
    if !explicit("decorations") {
        win.decorations = true;
    }
    if !explicit("transparent") {
        win.transparent = false;
    }
    if !explicit("always-on-top") {
        win.always_on_top = false;
    }
    if !explicit("skip-taskbar") {
        win.skip_taskbar = false;
    }
    if !explicit("focusable") {
        win.focusable = true;
    }
    if !explicit("shadow") {
        win.shadow = true;
    }
    if !explicit("resizable") {
        win.resizable = true;
    }
    if !explicit("all-workspaces") {
        win.all_workspaces = false;
    }
}

/// GUI processes started from SSH/agents often miss the user-session env. On Linux,
/// WebKit's audio stack then fails to reach PipeWire/Pulse (ALSOFT "Failed to connect
/// PipeWire"). Fill only the missing variables from the current uid's runtime dir.
#[cfg(target_os = "linux")]
fn hydrate_linux_session_env() {
    use std::path::Path;
    let missing = |key: &str| std::env::var_os(key).map_or(true, |v| v.is_empty());
    let uid = unsafe { libc::getuid() };
    let runtime = format!("/run/user/{uid}");
    if missing("XDG_RUNTIME_DIR") && Path::new(&runtime).is_dir() {
        std::env::set_var("XDG_RUNTIME_DIR", &runtime);
    }
    let bus = format!("{runtime}/bus");
    if missing("DBUS_SESSION_BUS_ADDRESS") && Path::new(&bus).exists() {
        std::env::set_var("DBUS_SESSION_BUS_ADDRESS", format!("unix:path={bus}"));
    }
    let pulse = format!("{runtime}/pulse/native");
    if missing("PULSE_SERVER") && Path::new(&pulse).exists() {
        std::env::set_var("PULSE_SERVER", format!("unix:{pulse}"));
    }
}

/// Windows release builds are GUI-subsystem binaries, so a direct launch from cmd or
/// PowerShell has no stdout and `--version`/`--help` look empty. Attach to the caller's
/// console when one exists (launched from Explorer there is none and this is a no-op).
/// GUI parents (aiti-dialog, video-studio) pass pipes explicitly and are unaffected.
#[cfg(windows)]
fn attach_parent_console() {
    if std::env::var_os("AITI_DESKTOP_WIDGET_NO_CONSOLE").is_some() {
        return;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn AttachConsole(process_id: u32) -> i32;
    }
    const ATTACH_PARENT_PROCESS: u32 = 0xFFFF_FFFF;
    unsafe {
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

fn main() {
    #[cfg(windows)]
    attach_parent_console();
    #[cfg(target_os = "linux")]
    hydrate_linux_session_env();
    let raw: Vec<String> = std::env::args().skip(1).collect();
    if raw.iter().any(|a| a == "--help" || a == "-h") {
        print_help();
        return;
    }
    if raw.iter().any(|a| a == "--version" || a == "-V") {
        println!("aiti-desktop-widget {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let mut config_file: Option<String> = None;
    let mut config_json: Option<String> = None;
    let mut positional_url: Option<String> = None;
    let mut cli: Vec<(String, String)> = Vec::new();
    let mut cli_url = false;
    let mut cli_html = false;

    let mut i = 0;
    while i < raw.len() {
        let arg = &raw[i];
        if !arg.starts_with("--") {
            if arg.starts_with('-') {
                die(&format!("unknown option {arg:?} (try --help)"));
            }
            if positional_url.is_some() {
                die(&format!("unexpected argument {arg:?} (url already given)"));
            }
            positional_url = Some(arg.clone());
            i += 1;
            continue;
        }
        let body = &arg[2..];
        let (key, value) = match body.split_once('=') {
            Some((key, value)) => (key.to_string(), Some(value.to_string())),
            None => {
                let key = body.to_string();
                let value = match raw.get(i + 1) {
                    Some(next) if !next.starts_with("--") => {
                        let value = next.clone();
                        i += 1;
                        Some(value)
                    }
                    _ => None,
                };
                (key, value)
            }
        };
        match key.as_str() {
            "config" => {
                config_file = Some(value.unwrap_or_else(|| die("--config requires a path")))
            }
            "config-json" => {
                config_json = Some(value.unwrap_or_else(|| die("--config-json requires JSON")))
            }
            "html" | "root" | "display" | "open-file" => {
                // These need a real value; a bare `--html` must not become "true".
                let value = value.unwrap_or_else(|| die(&format!("--{key} requires a value")));
                if key == "html" {
                    cli_html = true;
                }
                cli.push((key, value));
            }
            _ => {
                if key == "url" {
                    cli_url = true;
                }
                cli.push((key, value.unwrap_or_else(|| "true".to_string())));
            }
        }
        i += 1;
    }

    let mut merged = Value::Object(Default::default());
    // User-level defaults: the app config dir's default.json (installers create it;
    // bare binaries usually have none). Lowest precedence of the file layers — CLI
    // and --config/--config-json always win.
    if let Some(dir) = app_config_dir(&config_identifier()) {
        let default_path = dir.join("default.json");
        if default_path.is_file() {
            match std::fs::read_to_string(&default_path) {
                Ok(text) => match serde_json::from_str::<Value>(&text) {
                    Ok(value) => merge(&mut merged, value),
                    Err(e) => eprintln!("aiti-desktop-widget: ignoring invalid default.json: {e}"),
                },
                Err(e) => eprintln!("aiti-desktop-widget: cannot read default.json: {e}"),
            }
        }
    }
    if let Some(path) = &config_file {
        let text = std::fs::read_to_string(path)
            .unwrap_or_else(|e| die(&format!("cannot read config {path:?}: {e}")));
        let value: Value = serde_json::from_str(&text)
            .unwrap_or_else(|e| die(&format!("invalid config JSON {path:?}: {e}")));
        merge(&mut merged, value);
    }
    if let Some(text) = &config_json {
        let value: Value = serde_json::from_str(text)
            .unwrap_or_else(|e| die(&format!("invalid --config-json: {e}")));
        merge(&mut merged, value);
    }

    // app.json's window defaults are the lowest file layer: CLI and --config win.
    let explicit_size = cli.iter().any(|(key, _)| key == "width" || key == "height")
        || merged.get("window").and_then(|w| w.get("width")).is_some()
        || merged.get("window").and_then(|w| w.get("height")).is_some();
    let explicit_title = cli.iter().any(|(key, _)| key == "title")
        || merged.get("window").and_then(|w| w.get("title")).is_some();
    let config_window_keys: std::collections::HashSet<String> = merged
        .get("window")
        .and_then(|window| window.as_object())
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default();
    let mut cfg: Config =
        serde_json::from_value(merged).unwrap_or_else(|e| die(&format!("invalid config: {e}")));
    for (key, value) in &cli {
        apply_cli(&mut cfg, key, value);
    }
    // No entry given: a shell installed next to an app.json (the deb's
    // /usr/bin symlink, the .app's MacOS payload) runs that app — the
    // command-line entry point equals the app icon, and the app preset below
    // (a normal application window) applies to it too.
    if cfg.app.trim().is_empty()
        && cfg.url.trim().is_empty()
        && cfg.html.trim().is_empty()
        && !cli
            .iter()
            .any(|(k, _)| k == "app" || k == "url" || k == "html")
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let candidate = dir.join("app.json");
                if candidate.exists() {
                    cfg.app = candidate.to_string_lossy().to_string();
                    // Closing the window hides to the tray instead of ending
                    // everything — the installed menu entry's flags — and the
                    // tray itself is on: it is the way back to this launcher.
                    cfg.close_to_tray = true;
                    cfg.tray = true;
                }
            }
        }
    }
    if !cfg.app.trim().is_empty() {
        // Entry-point mode is a normal application window; the shell's widget
        // defaults (frameless, transparent, always on top, unfocusable) are for
        // overlays. Anything given explicitly still wins.
        let explicit =
            |key: &str| config_window_keys.contains(key) || cli.iter().any(|(k, _)| k == key);
        app_window_defaults(&mut cfg, &explicit);
    }
    if let Some(url) = positional_url {
        if cli.iter().any(|(key, _)| key == "url") {
            die("url given twice (positional and --url)");
        }
        // Positional url is CLI-level: it overrides config.url.
        cfg.url = url;
        cli_url = true;
    }
    // CLI beats config on the url/html choice too: an explicit side clears the other.
    if cli_html && !cli_url {
        cfg.url.clear();
    }
    if cli_url && !cli_html {
        cfg.html.clear();
    }

    if cfg.schema > 1 {
        eprintln!(
            "aiti-desktop-widget: config schema {} is newer than supported (1); unknown fields ignored",
            cfg.schema
        );
    }
    // --open-file: validate before any window/hand-off; an invalid request gets
    // a visible error page (never a silent exit from a GUI launch).
    let mut open_file_request: Option<(String, String)> = None;
    let mut open_file_error: Option<String> = None;
    if !cfg.open_file.trim().is_empty() {
        if !cfg.url.trim().is_empty() || !cfg.html.trim().is_empty() {
            open_file_error = Some("--open-file cannot be combined with --url/--html".to_string());
        } else {
            match open_file::validate_path(cfg.open_file.trim()) {
                Ok(path) => open_file_request = Some((path, open_file::new_request_id())),
                Err(error) => open_file_error = Some(error),
            }
        }
    }
    if let Some(error) = open_file_error {
        eprintln!("aiti-desktop-widget: open-file: {error}");
        let html = open_file_error_page(&error);
        let url = local_server::start_text(&html)
            .map(|page| page.url)
            .unwrap_or_else(|_| "about:blank".to_string());
        cfg.app.clear();
        cfg.html.clear();
        cfg.url = url;
        cfg.allow_remote = false;
        cfg.tray = false;
        cfg.close_to_tray = false;
        cfg.persist_geometry = false;
        cfg.launcher_url.clear();
        cfg.open_file.clear();
        open_file_request = None;
    }
    let open_file_host = Arc::new(open_file::OpenFileHost::new());
    if let Some((path, request_id)) = &open_file_request {
        open_file_host.request(path, Some(request_id));
    }
    let mut has_app = !cfg.app.trim().is_empty();
    // No entry given: a shell installed next to an app.json (the deb's
    // /usr/bin/pi-web-desktop symlink → ../lib/pi-web-desktop/aiti-desktop-widget)
    // runs that app — the command-line entry point equals the app icon.
    let has_app = !cfg.app.trim().is_empty();
    let has_url = !cfg.url.trim().is_empty();
    let has_html = !cfg.html.trim().is_empty();
    let has_launcher_url = !cfg.launcher_url.trim().is_empty();
    if has_launcher_url && has_app {
        die("--launcher-url pairs with --url, not with --app");
    }
    if has_launcher_url && !has_url {
        die("--launcher-url needs --url (the launcher UI to load)");
    }
    if has_app && (has_url || has_html) {
        die("--app is exclusive with --url and --html");
    }
    if !has_app && has_url && has_html {
        die("--url and --html are mutually exclusive");
    }
    if !has_app && !has_url && !has_html {
        die("--url, --html or --app is required");
    }
    // Entry-point mode: the shell starts the launcher app.json names and shows
    // its UI. The shell tray is always on there: it is how the user gets back to
    // the launcher once the window has navigated to an instance.
    // A second icon click / CLI launch must not flash the starting page:
    // hand "show" to the live instance's single-instance slot instead.
    if has_app
        && app_launch::show_existing_instance(
            &cfg.window.title,
            open_file_request
                .as_ref()
                .map(|(path, request_id)| (path.as_str(), request_id.as_str())),
        )
    {
        eprintln!("aiti-desktop-widget: pi-web is already open — brought it to the front");
        return;
    }
    let mut app_window: Option<app_launch::AppWindow> = None;
    if has_app {
        let prepared = app_launch::prepare(
            cfg.app.trim(),
            &app_launch::runtime_dirs(),
            open_file_request.as_ref().map(|(path, _)| path.as_str()),
        );
        if let Some(win) = &prepared.app.manifest.window {
            if !explicit_size {
                if let Some(width) = win.width {
                    cfg.window.width = width;
                }
                if let Some(height) = win.height {
                    cfg.window.height = height;
                }
            }
            if !explicit_title {
                if let Some(title) = &win.title {
                    cfg.window.title = title.clone();
                }
            }
        }
        cfg.url = prepared.initial_url.clone();
        cfg.tray = true;
        app_window = Some(prepared);
    }
    if has_html {
        let root = cfg.root.trim();
        let raw = cfg.html.trim();
        // `--html <file>[?query]`: keep the query string on the generated loopback URL.
        let (path, suffix) = if let Some((path, query)) = raw.split_once('?') {
            (path, format!("?{query}"))
        } else if let Some((path, fragment)) = raw.split_once('#') {
            (path, format!("#{fragment}"))
        } else {
            (raw, String::new())
        };
        match local_server::start_page(path, Some(root).filter(|r| !r.is_empty())) {
            Ok(page) => {
                let mut url = page.url;
                url.push_str(&suffix);
                eprintln!(
                    "aiti-desktop-widget: --html served from {} at {}",
                    page.root.display(),
                    url
                );
                cfg.url = url;
            }
            Err(e) => die(&e),
        }
    }
    cfg.window.display = cfg
        .window
        .display
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Err(e) = allowed_url(cfg.url.trim(), cfg.allow_remote) {
        die(&e);
    }
    if cfg.window.width <= 0.0 || cfg.window.height <= 0.0 {
        die("width/height must be > 0");
    }
    if !(0.1..=5.0).contains(&cfg.window.zoom) {
        die("zoom must be in 0.1..=5.0");
    }
    if cfg.window.click_through && cfg.window.draggable {
        die("--click-through and --draggable are mutually exclusive (a click-through window cannot receive drag events)");
    }

    let state_path: Option<PathBuf> = if !cfg.state_file.trim().is_empty() {
        Some(PathBuf::from(cfg.state_file.trim()))
    } else if cfg.persist_geometry {
        app_config_dir(&config_identifier()).map(|dir| dir.join("geometry.json"))
    } else {
        None
    };
    // An explicit CLI placement wins over the persisted geometry: passing x/y/display/
    // center on the CLI means the caller knows where the window belongs this time.
    let restore_geometry = cfg.persist_geometry
        && !cli
            .iter()
            .any(|(key, _)| matches!(key.as_str(), "x" | "y" | "display" | "center"));
    // The icon path from app.json is relative to the app dir — resolve it
    // there (or next to the exe) before loading: shortcuts launch the shell
    // with an arbitrary working directory (often the home dir), and a
    // cwd-relative miss is how the tray ended up blank on windows.
    let icon_path = {
        let raw = std::path::PathBuf::from(cfg.icon.trim());
        if raw.is_absolute() {
            raw
        } else {
            let app_dir = std::path::PathBuf::from(cfg.app.trim())
                .parent()
                .map(|p| p.to_path_buf());
            let exe_dir = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|p| p.to_path_buf()));
            match app_dir.or(exe_dir) {
                Some(dir) => dir.join(raw),
                None => raw,
            }
        }
    };
    let icon = if cfg.icon.trim().is_empty() {
        None
    } else {
        Some(match load_icon(icon_path.to_string_lossy().as_ref()) {
            Ok(image) => image,
            Err(e) => die(&e),
        })
    };
    let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    run(
        cfg,
        state_path,
        restore_geometry,
        icon,
        app_window,
        context,
        open_file_host,
    );
}

fn escape_page_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Small visible error page for an invalid `--open-file` request.
fn open_file_error_page(error: &str) -> String {
    let message = escape_page_text(error);
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><title>pi-web-desktop — cannot open file</title>
<style>html,body{{height:100%;margin:0}}body{{display:grid;place-items:center;font:14px/1.6 system-ui,"Noto Sans CJK SC",sans-serif;background:#14181d;color:#e6e8eb}}
.m{{max-width:620px;padding:24px}}h1{{font-size:17px;margin:0 0 10px}}pre{{white-space:pre-wrap;word-break:break-word;background:#1d2228;border:1px solid #2c333b;border-radius:8px;padding:10px 12px;color:#fca5a5}}
.d{{color:#9aa3ad;font-size:12px;margin-top:12px}}</style></head>
<body><div class="m"><h1>pi-web-desktop cannot open this file</h1><pre>{message}</pre>
<p class="d">pi-web-desktop opens only *.ppt.html and scene.json files.</p></div></body></html>"#
    )
}

fn print_help() {
    println!(
        "aiti-desktop-widget {} — frameless desktop widget shell",
        env!("CARGO_PKG_VERSION")
    );
    println!();
    println!("Usage: aiti-desktop-widget <url> [options]");
    println!("       aiti-desktop-widget --url <url> [options]");
    println!("       aiti-desktop-widget --html <file>[?query] [--root <dir>] [options]");
    println!("       aiti-desktop-widget --config <path> [options]");
    println!();
    println!("Core options:");
    println!(
        "  --url <url>              page to load (http/https; or pass as the first positional arg)"
    );
    println!(
        "  --html <file>[?query]    local HTML page, served over a loopback origin (no --url)"
    );
    println!(
        "  --root <dir>             static root for --html (default: the HTML file's directory)"
    );
    println!("  --width <px>             window width (default 800)");
    println!("  --height <px>            window height (default 120)");
    println!("  --x <px> --y <px>        initial position (relative to --display when set)");
    println!("  --display <index|name>   monitor to place the window on; missing x/y are centered");
    println!("  --center <bool>          center on the selected/primary monitor (default false)");
    println!("  --title <text>           window title (default aiti-desktop-widget)");
    println!("  --click-through <bool>   pass mouse events through (default false)");
    println!(
        "  --draggable <bool>       enable drag (default false; exclusive with click-through)"
    );
    println!("  --drag-region <css>      elements used as drag handles (default: 16px top strip)");
    println!("  --all-workspaces <bool>  show on every Space (macOS; default true)");
    println!("  --always-on-top <bool>   default true");
    println!("  --decorations <bool>     default false");
    println!("  --transparent <bool>     default true");
    println!("  --skip-taskbar <bool>    default true");
    println!("  --focusable <bool>       default false");
    println!("  --shadow <bool>          default false");
    println!("  --resizable <bool>       default false (size locked via min=max constraints)");
    println!("  --zoom <factor>          page zoom 0.1..5.0 (default 1.0; macOS 11+)");
    println!("  --allow-remote <bool>    allow non-localhost URLs (default false)");
    println!("  --icon <path>            window/taskbar icon (png or ico)");
    println!("  --tray <bool>            system tray icon with Show/Hide/Quit (default false)");
    println!("  --close-to-tray <bool>   hide on close instead of exiting (default false; pair with --tray)");
    println!("  --persist-geometry <bool>  remember/restore size & position (default false)");
    println!("  --state-file <path>      geometry state file (default <config dir>/geometry.json)");
    println!("  --config <path>          runtime JSON config");
    println!("  --config-json <json>     inline runtime JSON config");
    println!("  --open-file <path>       open a local *.ppt.html / scene.json in a local instance");
    println!("  -h, --help               show this help");
    println!("  -V, --version            show version");
    println!();
    println!("Precedence: CLI > --config / --config-json > defaults.");
    println!("stdin JSONL: {{\"cmd\":\"move\",\"x\":..,\"y\":..}} / move+display / center / resize / navigate / set / displays / show / hide / close / open-file");
    println!(
        "stdout JSONL: ready (url, display, monitors, x, y, width, height) / displays / moved / resized / tray / hidden / shown / closed"
    );
}

fn run(
    mut cfg: Config,
    mut state_path: Option<PathBuf>,
    restore_geometry: bool,
    icon: Option<tauri::image::Image<'static>>,
    app_window: Option<app_launch::AppWindow>,
    context: tauri::Context<tauri::Wry>,
    open_file: Arc<open_file::OpenFileHost>,
) {
    let init_script = if cfg.window.draggable {
        Some(drag_script(&cfg.window.drag_region))
    } else {
        None
    };
    let allow_remote = cfg.allow_remote;
    let initial_url = cfg.url.clone();
    // macOS renders status items at ~22pt and does not downscale: the tray gets
    // a properly sized copy while the window/taskbar icon keeps full resolution.
    let tray_icon = icon
        .as_ref()
        .map(|image| tray_sized_icon(image, std::env::consts::OS.to_string()));

    // The launcher child handle for the exit hook (the setup closure consumes
    // the AppWindow itself).
    let exit_child = app_window.as_ref().map(|app| app.child.clone());
    let exit_hook_child = exit_child.clone();
    // The page may ask to go back to the launcher; the address stays here.
    let home_state = app_window
        .as_ref()
        .map(|app| app.launcher_url.clone())
        .unwrap_or_else(|| Arc::new(Mutex::new(None)));
    if !cfg.launcher_url.trim().is_empty() {
        if let Ok(mut slot) = home_state.lock() {
            if slot.is_none() {
                *slot = Some(cfg.launcher_url.clone());
            }
        }
    }
    open_file.bind_home(home_state.clone());
    let open_file_setup = Arc::clone(&open_file);
    // All tray text comes from app.json's i18n labels; the shell only resolves
    // the best key for the system locale (English defaults when undeclared).
    let tray_labels = app_window
        .as_ref()
        .map(|w| {
            w.app
                .manifest
                .i18n
                .tray_labels(tauri_plugin_os::locale().as_deref())
        })
        .unwrap_or_default();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_os::init())
        .manage(AppHome(home_state))
        .invoke_handler(tauri::generate_handler![app_home])
        .setup(move |app| {
            // Entry-point mode: the app manifest's icon feeds the window AND
            // the tray (the CLI --icon from the window path is absent here).
            // Resolved BEFORE the tray is built — the tray used to receive the
            // unoverridden (empty) icon and render as a blank placeholder.
            let icon = match app_window.as_ref() {
                Some(app_win) => {
                    let icon_path = app_win.app.dir.join(&app_win.app.manifest.icon);
                    match load_icon(icon_path.to_string_lossy().as_ref()) {
                        Ok(image) => Some(image),
                        Err(_) => icon,
                    }
                }
                None => icon,
            };
            // The tray gets a small opaque variant (see resize_rgba_nearest).
            let tray_icon = icon.as_ref().map(|image| {
                let (data, w, h) =
                    resize_rgba_nearest(image.rgba(), image.width(), image.height(), 32);
                tauri::image::Image::new_owned(data, w, h)
            });
            let mut win = cfg.window.clone();
            let displays = displays_from_app(app.handle());
            // Restore persisted geometry (opt-in). If the saved geometry no longer
            // lands on any current monitor (unplugged display, resolution change),
            // fall back to centering instead of restoring an off-screen window.
            if restore_geometry {
                if let Some(path) = &state_path {
                    if let Some(saved) = geometry::load_entry(path, &win.title) {
                        if saved.restorable_on(&displays) {
                            win.width = saved.width;
                            win.height = saved.height;
                            win.x = Some(saved.x);
                            win.y = Some(saved.y);
                            win.display = None;
                            win.center = false;
                        } else {
                            win.x = None;
                            win.y = None;
                            win.display = None;
                            win.center = true;
                        }
                    }
                }
            }
            let selected = if win.display.is_some() || win.center {
                match display::select_display(&displays, win.display.as_deref()) {
                    Ok(index) => Some(index),
                    Err(e) => {
                        eprintln!("aiti-desktop-widget: {e}");
                        std::process::exit(2);
                    }
                }
            } else {
                None
            };
            let placement = selected.map(|index| {
                let target = &displays[index];
                let offset = display::logical_offset(
                    target, win.width, win.height, win.x, win.y, win.center,
                );
                display::physical_position(target, offset)
            });
            let url = Url::parse(cfg.url.trim()).expect("validated url");
            let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title(&win.title)
                .inner_size(win.width, win.height)
                .decorations(win.decorations)
                .transparent(win.transparent)
                .always_on_top(win.always_on_top)
                .skip_taskbar(win.skip_taskbar)
                .visible_on_all_workspaces(win.all_workspaces)
                .focusable(win.focusable)
                .focused(false)
                .shadow(win.shadow)
                .resizable(true)
                .visible(false);
            if placement.is_none() {
                if let (Some(x), Some(y)) = (win.x, win.y) {
                    builder = builder.position(x, y);
                }
            }
            if let Some(script) = &init_script {
                builder = builder.initialization_script(script.clone());
            }
            if let Some(image) = &icon {
                // The image data was already decoded successfully in load_icon; a
                // failure here means the platform rejected a valid image, which is
                // fatal (the builder is consumed by icon() and cannot be recovered).
                builder = builder
                    .icon(image.clone())
                    .map_err(|e| format!("icon rejected: {e}"))?;
            }
            let window = builder.build()?;
            open_file_setup.set_window(window.clone());
            open_file_setup.set_target(&initial_url, false);
            // Position before show() so a placement on a secondary monitor never flashes
            // at the default location. Physical coordinates avoid mixed-DPI scaling errors
            // in the window manager's logical space.
            if let Some((x, y)) = placement {
                let _ = window.set_position(PhysicalPosition::new(x, y));
            }
            if (win.zoom - 1.0).abs() > f64::EPSILON {
                let _ = window.set_zoom(win.zoom);
            }
            window.show()?;
            #[cfg(target_os = "macos")]
            {
                // macOS assigns new windows to the Space that is current when the app is
                // launched; a HUD should follow the user across Spaces.
                let _ = window.set_visible_on_all_workspaces(win.all_workspaces);
            }
            // GTK ignores inner_size for non-resizable windows (it falls back to the
            // webview's natural size), so keep the window resizable and lock the size
            // through min=max constraints instead.
            if !win.resizable {
                let _ = window.set_size_constraints(WindowSizeConstraints {
                    min_width: Some(PixelUnit::Logical(LogicalUnit::new(win.width))),
                    min_height: Some(PixelUnit::Logical(LogicalUnit::new(win.height))),
                    max_width: Some(PixelUnit::Logical(LogicalUnit::new(win.width))),
                    max_height: Some(PixelUnit::Logical(LogicalUnit::new(win.height))),
                });
            }
            // Cursor-ignore must run after the GTK window is realized: tao's
            // CursorIgnoreEvents handler unwraps the GtkWindow, which is None before show().
            if win.click_through {
                let _ = window.set_ignore_cursor_events(true);
            }
            if cfg.tray {
                let home = app_window.as_ref().map(|app| app.launcher_url.clone());
                if let Err(e) = build_tray(app.handle(), tray_icon.as_ref(), home, &tray_labels) {
                    eprintln!("aiti-desktop-widget: tray unavailable: {e}");
                }
            }
            let writer = match (&state_path, cfg.persist_geometry) {
                (Some(path), true) => Some(geometry::GeometryWriter::spawn(path.clone())),
                _ => None,
            };
            let mut ready = json!({
                "t": "ready",
                "label": "main",
                "url": initial_url,
                "display": selected,
                "monitors": monitors_json(&displays),
            });
            if let Some(g) = capture_geometry(&window) {
                ready["x"] = json!(g.x);
                ready["y"] = json!(g.y);
                ready["width"] = json!(g.width);
                ready["height"] = json!(g.height);
            }
            emit(ready);
            let launcher_child = app_window.as_ref().map(|app| app.child.clone());
            if let Some(app_win) = app_window {
                // Starts navigating the window from the launcher's stdout.
                app_win.attach(window.clone(), open_file_setup.clone());
            }
            watch_events(
                window.clone(),
                writer,
                state_path,
                win.title.clone(),
                cfg.close_to_tray,
                launcher_child,
            );
            let stdin_launcher_url = if exit_child.is_none() && !cfg.launcher_url.trim().is_empty()
            {
                Some(cfg.launcher_url.trim().to_string())
            } else {
                None
            };
            start_stdin(
                window,
                allow_remote,
                !win.resizable,
                win.width,
                win.height,
                stdin_launcher_url,
                open_file_setup.clone(),
            );
            Ok(())
        })
        .build(context)
        .expect("error while building aiti-desktop-widget");
    // Tray Quit and app.exit() bypass the window's CloseRequested handler, so
    // the launcher child is killed on the run loop's own exit event instead:
    // whatever way the shell goes down, its launcher must not survive orphaned
    // (an orphaned --home keeps the single-instance slot, and the next icon
    // click hands "show" to a ghost — nothing ever shows).
    if let Some(child) = exit_hook_child {
        let open_file_run = Arc::clone(&open_file);
        app.run(move |_app, event| match event {
            tauri::RunEvent::Exit => app_launch::kill_launcher(&child),
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => handle_opened_urls(&open_file_run, &urls),
            _ => {
                let _ = &open_file_run;
            }
        });
    } else {
        let open_file_run = Arc::clone(&open_file);
        app.run(move |_app, event| match event {
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => handle_opened_urls(&open_file_run, &urls),
            _ => {
                let _ = &open_file_run;
            }
        });
    }
}

#[cfg(target_os = "macos")]
fn handle_opened_urls(open_file: &Arc<open_file::OpenFileHost>, urls: &[Url]) {
    for url in urls {
        if url.scheme() != "file" {
            continue;
        }
        let Ok(path) = url.to_file_path() else {
            continue;
        };
        let text = path.to_string_lossy().to_string();
        match open_file::validate_path(&text) {
            Ok(valid) => open_file.request(&valid, None),
            Err(error) => eprintln!("aiti-desktop-widget: Opened ignored: {error}"),
        }
    }
}

fn displays_from_app(app: &AppHandle) -> Vec<display::DisplayInfo> {
    let primary = app.primary_monitor().ok().flatten();
    let available = app.available_monitors().unwrap_or_default();
    collect_displays(&available, primary.as_ref())
}

fn displays_from_window(window: &WebviewWindow) -> Vec<display::DisplayInfo> {
    let primary = window.primary_monitor().ok().flatten();
    let available = window.available_monitors().unwrap_or_default();
    collect_displays(&available, primary.as_ref())
}

fn collect_displays(
    available: &[tauri::Monitor],
    primary: Option<&tauri::Monitor>,
) -> Vec<display::DisplayInfo> {
    let primary_key = primary.map(display_key);
    let displays: Vec<display::DisplayInfo> = available
        .iter()
        .enumerate()
        .map(|(index, monitor)| {
            display_info(index, monitor, primary_key == Some(display_key(monitor)))
        })
        .collect();
    let primary_info = primary.map(|monitor| display_info(0, monitor, true));
    display::ensure_primary(displays, primary_info)
}

fn display_key(
    monitor: &tauri::Monitor,
) -> (tauri::PhysicalPosition<i32>, tauri::PhysicalSize<u32>) {
    (*monitor.position(), *monitor.size())
}

fn display_info(index: usize, monitor: &tauri::Monitor, primary: bool) -> display::DisplayInfo {
    display::DisplayInfo {
        index,
        name: monitor.name().cloned(),
        physical_x: monitor.position().x,
        physical_y: monitor.position().y,
        physical_width: monitor.size().width,
        physical_height: monitor.size().height,
        scale: monitor.scale_factor(),
        primary,
    }
}

fn monitors_json(displays: &[display::DisplayInfo]) -> Value {
    Value::Array(
        displays
            .iter()
            .map(|d| {
                json!({
                    "index": d.index,
                    "name": d.name,
                    "primary": d.primary,
                    "x": d.logical_x(),
                    "y": d.logical_y(),
                    "width": d.logical_width(),
                    "height": d.logical_height(),
                    "scale": d.scale,
                    "physical": {
                        "x": d.physical_x,
                        "y": d.physical_y,
                        "width": d.physical_width,
                        "height": d.physical_height,
                    }
                })
            })
            .collect(),
    )
}

/// Index of the monitor that currently contains the window's center.
fn current_display(window: &WebviewWindow, displays: &[display::DisplayInfo]) -> Option<usize> {
    let position = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    let scale = window.scale_factor().unwrap_or(1.0).max(0.001);
    let cx = f64::from(position.x + size.width as i32 / 2) / scale;
    let cy = f64::from(position.y + size.height as i32 / 2) / scale;
    display::display_at(displays, cx, cy)
}

fn watch_events(
    window: WebviewWindow,
    writer: Option<geometry::GeometryWriter>,
    state_path: Option<PathBuf>,
    title: String,
    close_to_tray: bool,
    launcher_child: Option<Arc<Mutex<Option<Child>>>>,
) {
    let handle = window.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Moved(pos) => {
            let scale = handle.scale_factor().unwrap_or(1.0);
            emit(json!({
                "t": "moved",
                "x": f64::from(pos.x) / scale,
                "y": f64::from(pos.y) / scale,
            }));
            if let Some(writer) = &writer {
                if let Some(g) = capture_geometry(&handle) {
                    writer.update(&title, g);
                }
            }
        }
        tauri::WindowEvent::Resized(size) => {
            let scale = handle.scale_factor().unwrap_or(1.0);
            emit(json!({
                "t": "resized",
                "width": f64::from(size.width) / scale,
                "height": f64::from(size.height) / scale,
            }));
            if let Some(writer) = &writer {
                if let Some(g) = capture_geometry(&handle) {
                    writer.update(&title, g);
                }
            }
        }
        tauri::WindowEvent::CloseRequested { api, .. } => {
            // Last write wins synchronously: the debounced writer may still have the
            // pre-close state queued while the process is about to exit.
            if let Some(path) = &state_path {
                if let Some(g) = capture_geometry(&handle) {
                    let _ = geometry::save_entry(path, &title, &g);
                }
            }
            if close_to_tray {
                // The tray owns the exit path (Quit calls app.exit, which bypasses
                // this event); closing the window must only hide it.
                api.prevent_close();
                let _ = handle.hide();
                emit(json!({ "t": "hidden" }));
            } else {
                // The launcher UI process dies with its window; the pi-web
                // servers it started are detached and stay.
                if let Some(child) = &launcher_child {
                    app_launch::kill_launcher(child);
                }
                emit(json!({ "t": "closed" }));
            }
        }
        tauri::WindowEvent::Destroyed => emit(json!({ "t": "destroyed" })),
        _ => {}
    });
}

fn start_stdin(
    window: WebviewWindow,
    allow_remote: bool,
    size_locked: bool,
    width: f64,
    height: f64,
    launcher_url: Option<String>,
    open_file: Arc<open_file::OpenFileHost>,
) {
    let nav_generation = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let value: Value = match serde_json::from_str(line) {
                Ok(value) => value,
                Err(e) => {
                    eprintln!("aiti-desktop-widget: stdin JSON error: {e}");
                    continue;
                }
            };
            match value.get("cmd").and_then(Value::as_str).unwrap_or("") {
                "navigate" => {
                    let Some(raw) = value.get("url").and_then(Value::as_str) else {
                        eprintln!("aiti-desktop-widget: navigate needs url");
                        continue;
                    };
                    match allowed_url(raw, allow_remote) {
                        Ok(url) => {
                            if let Err(e) = window.navigate(url.clone()) {
                                eprintln!("aiti-desktop-widget: navigate failed: {e}");
                                continue;
                            }
                            let local_fs = value
                                .get("localFs")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            open_file.set_target(raw, local_fs);
                            // Away from the launcher UI: leave a way back on the
                            // page (same idea as the app-launch flow's injection).
                            if let Some(home) = &launcher_url {
                                let home = home.clone();
                                if home != url.as_str() {
                                    let retry_window = window.clone();
                                    let retry_generation = nav_generation.clone();
                                    let retry_home = home.clone();
                                    let my_generation =
                                        retry_generation.fetch_add(1, Ordering::SeqCst) + 1;
                                    std::thread::spawn(move || {
                                        for delay in [800u64, 1200, 2500, 4000] {
                                            std::thread::sleep(std::time::Duration::from_millis(
                                                delay,
                                            ));
                                            if retry_generation.load(Ordering::SeqCst)
                                                != my_generation
                                            {
                                                return;
                                            }
                                            let _ = retry_window.eval(
                                                &crate::app_launch::home_button_script(&retry_home),
                                            );
                                        }
                                    });
                                }
                            }
                        }
                        Err(e) => eprintln!("aiti-desktop-widget: {e}"),
                    }
                }
                "open-file" => {
                    let Some(path) = value.get("path").and_then(Value::as_str) else {
                        eprintln!("aiti-desktop-widget: open-file needs path");
                        continue;
                    };
                    let request_id = value.get("requestId").and_then(Value::as_str);
                    open_file.request(path, request_id);
                }
                "move" => {
                    let display = display_field(&value);
                    if display.is_some() {
                        if let Err(e) = place_on_display(
                            &window,
                            display.as_deref(),
                            num(&value, "x"),
                            num(&value, "y"),
                            false,
                            width,
                            height,
                        ) {
                            eprintln!("aiti-desktop-widget: move failed: {e}");
                        }
                    } else if let (Some(x), Some(y)) = (num(&value, "x"), num(&value, "y")) {
                        let _ = window.set_position(LogicalPosition::new(x, y));
                    } else {
                        eprintln!("aiti-desktop-widget: move needs x and y (or a display)");
                    }
                }
                "center" => {
                    let display = display_field(&value);
                    if let Err(e) = place_on_display(
                        &window,
                        display.as_deref(),
                        None,
                        None,
                        true,
                        width,
                        height,
                    ) {
                        eprintln!("aiti-desktop-widget: center failed: {e}");
                    }
                }
                "displays" => {
                    let displays = displays_from_window(&window);
                    emit(json!({
                        "t": "displays",
                        "display": current_display(&window, &displays),
                        "monitors": monitors_json(&displays),
                    }));
                }
                "resize" => {
                    if let (Some(width), Some(height)) =
                        (num(&value, "width"), num(&value, "height"))
                    {
                        // A locked (non user-resizable) window still accepts programmatic
                        // resize: move the min=max constraints first, then apply the size.
                        if size_locked {
                            let _ = window.set_size_constraints(WindowSizeConstraints {
                                min_width: Some(PixelUnit::Logical(LogicalUnit::new(width))),
                                min_height: Some(PixelUnit::Logical(LogicalUnit::new(height))),
                                max_width: Some(PixelUnit::Logical(LogicalUnit::new(width))),
                                max_height: Some(PixelUnit::Logical(LogicalUnit::new(height))),
                            });
                        }
                        let _ = window.set_size(LogicalSize::new(width, height));
                    } else {
                        eprintln!("aiti-desktop-widget: resize needs width and height");
                    }
                }
                "set" => {
                    if let Some(on) = value.get("alwaysOnTop").and_then(Value::as_bool) {
                        let _ = window.set_always_on_top(on);
                    }
                    if let Some(on) = value.get("clickThrough").and_then(Value::as_bool) {
                        let _ = window.set_ignore_cursor_events(on);
                    }
                    if let Some(on) = value.get("decorations").and_then(Value::as_bool) {
                        let _ = window.set_decorations(on);
                    }
                    if let Some(on) = value.get("allWorkspaces").and_then(Value::as_bool) {
                        let _ = window.set_visible_on_all_workspaces(on);
                    }
                    if let Some(zoom) = value.get("zoom").and_then(Value::as_f64) {
                        let _ = window.set_zoom(zoom);
                    }
                }
                "show" => {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                    emit(json!({ "t": "shown" }));
                }
                "hide" => {
                    let _ = window.hide();
                    emit(json!({ "t": "hidden" }));
                }
                "close" => {
                    let _ = window.close();
                    // Keep reading: with --close-to-tray the window is only hidden
                    // and a later `show` must still reach it. A real close ends the
                    // process, and this thread with it.
                }
                "quit" => {
                    // The same path the tray Quit takes (app.exit), so the run
                    // loop's Exit cleanup — stopping the launcher child — runs here too.
                    emit(json!({ "t": "quit" }));
                    window.app_handle().exit(0);
                }
                other => eprintln!("aiti-desktop-widget: unknown stdin cmd {other:?}"),
            }
        }
    });
}

fn num(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

fn display_field(value: &Value) -> Option<String> {
    match value.get("display") {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

/// Place the window on a monitor. `spec` = index/name/`primary`; `None` uses the
/// monitor currently containing the window (falling back to the primary one).
fn place_on_display(
    window: &WebviewWindow,
    spec: Option<&str>,
    x: Option<f64>,
    y: Option<f64>,
    center: bool,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let displays = displays_from_window(window);
    let index = match spec {
        Some(spec) => display::select_display(&displays, Some(spec))?,
        None => current_display(window, &displays)
            .or_else(|| Some(display::primary_index(&displays)))
            .ok_or_else(|| "no monitors reported by the window system".to_string())?,
    };
    let target = &displays[index];
    let offset = display::logical_offset(target, width, height, x, y, center);
    let (px, py) = display::physical_position(target, offset);
    window
        .set_position(PhysicalPosition::new(px, py))
        .map_err(|e| e.to_string())
}

/// Current window geometry in logical screen coordinates — the same units the
/// moved/resized events and the persisted state use, so restore and save stay
/// symmetric across DPI scales.
fn capture_geometry(window: &WebviewWindow) -> Option<geometry::Geometry> {
    let scale = window.scale_factor().ok()?;
    let position = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some(geometry::Geometry {
        width: f64::from(size.width) / scale,
        height: f64::from(size.height) / scale,
        x: f64::from(position.x) / scale,
        y: f64::from(position.y) / scale,
    })
}

/// App config dir computed from the identifier in tauri.conf.json (the same location
/// Tauri's path resolver would use): Linux `~/.config/<id>`, macOS
/// `~/Library/Application Support/<id>`, Windows `%APPDATA%\<id>`. Computed by hand
/// so `default.json` can be found before the Tauri app is built.
/// The app identifier from tauri.conf.json (the same value the Context would carry).
fn config_identifier() -> String {
    // Embedded at compile time: CARGO_MANIFEST_DIR only exists on the build
    // machine, so a released binary must not read the path at runtime.
    let text = include_str!("../tauri.conf.json");
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|value| {
            value
                .get("identifier")
                .and_then(|id| id.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_default()
}

fn app_config_dir(identifier: &str) -> Option<PathBuf> {
    let base = if cfg!(target_os = "windows") {
        PathBuf::from(std::env::var_os("APPDATA")?)
    } else if cfg!(target_os = "macos") {
        PathBuf::from(std::env::var_os("HOME")?)
            .join("Library")
            .join("Application Support")
    } else {
        match std::env::var_os("XDG_CONFIG_HOME") {
            Some(dir) if Path::new(&dir).is_absolute() => PathBuf::from(dir),
            _ => PathBuf::from(std::env::var_os("HOME")?).join(".config"),
        }
    };
    Some(base.join(identifier))
}

/// Nearest-neighbour RGBA resize. Windows tray icons are small (16-32 px);
/// handing the tray a 512px RGBA can render blank on some scaling setups.
fn resize_rgba_nearest(data: &[u8], w: u32, h: u32, target: u32) -> (Vec<u8>, u32, u32) {
    let mut out = Vec::with_capacity((target * target * 4) as usize);
    for y in 0..target {
        let sy = (y * h / target) as usize;
        for x in 0..target {
            let sx = (x * w / target) as usize;
            let i = (sy * w as usize + sx) * 4;
            out.extend_from_slice(&data[i..i + 4]);
        }
    }
    (out, target, target)
}

/// Decode a png/ico icon into an owned image (safe to keep for the tray lifetime).
fn load_icon(path: &str) -> Result<tauri::image::Image<'static>, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("cannot read icon {path:?}: {e}"))?;
    let image = tauri::image::Image::from_bytes(&bytes)
        .map_err(|e| format!("cannot decode icon {path:?}: {e}"))?;
    Ok(tauri::image::Image::new_owned(
        image.rgba().to_vec(),
        image.width(),
        image.height(),
    ))
}

/// Bilinear RGBA downscale (no image-crate dependency in the shell).
fn downscale_rgba(rgba: &[u8], sw: u32, sh: u32, tw: u32, th: u32) -> Vec<u8> {
    let mut out = vec![0u8; (tw as usize) * (th as usize) * 4];
    let fx = sw as f32 / tw as f32;
    let fy = sh as f32 / th as f32;
    for ty in 0..th {
        let sy = (ty as f32 + 0.5) * fy - 0.5;
        let y0 = sy.floor().max(0.0) as usize;
        let y1 = ((y0 + 1) as u32).min(sh - 1) as usize;
        let wy = (sy - y0 as f32).clamp(0.0, 1.0);
        for tx in 0..tw {
            let sx = (tx as f32 + 0.5) * fx - 0.5;
            let x0 = sx.floor().max(0.0) as usize;
            let x1 = ((x0 + 1) as u32).min(sw - 1) as usize;
            let wx = (sx - x0 as f32).clamp(0.0, 1.0);
            for c in 0..4 {
                let p00 = rgba[(y0 * sw as usize + x0) * 4 + c] as f32;
                let p01 = rgba[(y0 * sw as usize + x1) * 4 + c] as f32;
                let p10 = rgba[(y1 * sw as usize + x0) * 4 + c] as f32;
                let p11 = rgba[(y1 * sw as usize + x1) * 4 + c] as f32;
                let v = p00 * (1.0 - wx) * (1.0 - wy)
                    + p01 * wx * (1.0 - wy)
                    + p10 * (1.0 - wx) * wy
                    + p11 * wx * wy;
                out[(ty as usize * tw as usize + tx as usize) * 4 + c] =
                    v.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    out
}

/// A tray-sized copy of the icon: macOS renders status items at ~22pt and does
/// not downscale large images (a 512px logo would show as a tiny white blob),
/// other platforms get a 64px square. Window/taskbar icons keep the original.
fn tray_sized_icon(
    image: &tauri::image::Image<'static>,
    platform: std::string::String,
) -> tauri::image::Image<'static> {
    let target = if platform == "macos" { 44u32 } else { 64u32 };
    let longest = image.width().max(image.height());
    if longest <= target {
        return tauri::image::Image::new_owned(
            image.rgba().to_vec(),
            image.width(),
            image.height(),
        );
    }
    let scale = target as f64 / longest as f64;
    let tw = ((image.width() as f64) * scale).round() as u32;
    let th = ((image.height() as f64) * scale).round() as u32;
    let rgba = downscale_rgba(
        image.rgba(),
        image.width(),
        image.height(),
        tw.max(1),
        th.max(1),
    );
    tauri::image::Image::new_owned(rgba, tw.max(1), th.max(1))
}

/// Shell-side tray (opt-in `--tray true`): a generic Show/Hide/Quit menu so any page
/// gets tray controls even when it cannot build its own (remote URLs get no core
/// permissions). Menu actions are also reported on stdout for scripting.
///
/// The Linux backend loads libayatana-appindicator at run time, and its sys crate
/// panics when the library is missing. A tray that cannot be built must degrade to
/// "no tray", never take the window down with it, so the build runs under
/// catch_unwind (the deb declares the library; minimal window managers may not).
fn build_tray(
    app: &tauri::AppHandle,
    icon: Option<&tauri::image::Image<'static>>,
    home_url: Option<Arc<Mutex<Option<String>>>>,
    labels: &crate::lang::TrayLabels,
) -> Result<(), String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        build_tray_inner(app, icon, home_url, labels)
    }))
    .unwrap_or_else(|_| {
        Err("tray backend unavailable: libayatana-appindicator3 is not installed".to_string())
    })
}

fn build_tray_inner(
    app: &tauri::AppHandle,
    icon: Option<&tauri::image::Image<'static>>,
    home_url: Option<Arc<Mutex<Option<String>>>>,
    labels: &crate::lang::TrayLabels,
) -> Result<(), String> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri::Manager;

    let show = MenuItem::with_id(
        app,
        "widget-tray-show",
        labels.show.as_str(),
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let hide = MenuItem::with_id(
        app,
        "widget-tray-hide",
        labels.hide.as_str(),
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(
        app,
        "widget-tray-quit",
        labels.quit.as_str(),
        true,
        None::<&str>,
    )
    .map_err(|e| e.to_string())?;
    // In app mode the window turns into the chosen instance: the tray is the way
    // back to the launcher's list.
    let home = match &home_url {
        Some(_) => Some(
            MenuItem::with_id(
                app,
                "widget-tray-home",
                labels.launcher.as_str(),
                true,
                None::<&str>,
            )
            .map_err(|e| e.to_string())?,
        ),
        None => None,
    };
    let items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = match &home {
        Some(home) => vec![&show, &hide, home, &quit],
        None => vec![&show, &hide, &quit],
    };
    let menu = Menu::with_items(app, &items).map_err(|e| e.to_string())?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| {
            let id = event.id().as_ref();
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            match id {
                "widget-tray-show" => {
                    let _ = window.show();
                    let _ = window.set_focus();
                    emit(json!({ "t": "tray", "id": "main-tray", "action": "show" }));
                }
                "widget-tray-hide" => {
                    let _ = window.hide();
                    emit(json!({ "t": "tray", "id": "main-tray", "action": "hide" }));
                }
                "widget-tray-home" => {
                    let home = home_url
                        .as_ref()
                        .and_then(|url| url.lock().unwrap().clone());
                    if let Some(home) = home.and_then(|u| Url::parse(u.as_str()).ok()) {
                        let _ = window.navigate(home);
                    }
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                "widget-tray-quit" => {
                    emit(json!({ "t": "tray", "id": "main-tray", "action": "quit" }));
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            // Left click toggles the window; right click opens the menu.
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    if window.is_visible().unwrap_or(true) {
                        let _ = window.hide();
                    } else {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }
        });
    builder = match icon {
        Some(image) => builder.icon(image.clone()),
        None => match app.default_window_icon() {
            Some(image) => builder.icon(image.clone()),
            None => builder,
        },
    };
    builder.build(app).map_err(|e| e.to_string())?;
    Ok(())
}

/// Inject a drag handle. Priority: page-provided `data-tauri-drag-region` > `--drag-region`
/// selector > a 16px transparent strip at the top of the window.
fn drag_script(selector: &str) -> String {
    let selector = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".to_string());
    r#"
(function () {
  var SEL = __SELECTOR__;
  function install() {
    if (SEL) {
      var nodes = document.querySelectorAll(SEL);
      for (var i = 0; i < nodes.length; i += 1) {
        nodes[i].setAttribute('data-tauri-drag-region', 'deep');
      }
      return;
    }
    var grip = document.createElement('div');
    grip.setAttribute('data-tauri-drag-region', 'deep');
    grip.style.cssText = 'position:fixed;left:0;right:0;top:0;height:16px;z-index:2147483647;cursor:grab';
    (document.body || document.documentElement).appendChild(grip);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', install);
  } else {
    install();
  }
})();
"#
    .replace("__SELECTOR__", &selector)
}
