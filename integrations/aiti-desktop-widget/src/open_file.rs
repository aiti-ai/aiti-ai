//! Local-file hand-off for the desktop shell (`--open-file`).
//!
//! The OS launches the shell with a local `*.ppt.html` or `scene.json` path
//! (Windows right-click verb / Open With, Linux %f, macOS Opened). The shell
//! validates the path, keeps it pending and — only when the current page is a
//! local pi-web instance sharing this machine's filesystem (`localFs:true` from
//! the launcher) — injects a small dispatcher into the page:
//!   - stores the payload in sessionStorage (slow-hydration fallback), and
//!   - dispatches the `pi-web:open-file` CustomEvent.
//!
//! Remote pages and non-sharing local instances (Docker/WSL/tunnel) never get a
//! local path; the window goes back to the launcher home instead.

use serde_json::json;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{Url, WebviewWindow};

/// Opaque id used by the shell/page to dedupe repeated dispatches.
pub fn new_request_id() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{}-{}", now, std::process::id())
}

/// Validate a candidate path: absolute, existing regular file, and one of the
/// two supported names (`*.ppt.html` or `scene.json`). Returns the path on
/// success (never canonicalized: Windows `\\?\` prefixes break the page URLs).
pub fn validate_path(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Err("empty path".into());
    }
    let path = Path::new(value);
    if !path.is_absolute() {
        return Err(format!("path must be absolute: {value}"));
    }
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if !name.ends_with(".ppt.html") && name != "scene.json" {
        return Err("pi-web-desktop opens only *.ppt.html and scene.json files".into());
    }
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => Ok(value.to_string()),
        Ok(_) => Err(format!("not a regular file: {value}")),
        Err(_) => Err(format!("file not found: {value}")),
    }
}

pub fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

fn is_loopback_url(raw: &str) -> bool {
    Url::parse(raw)
        .ok()
        .and_then(|u| u.host_str().map(is_loopback_host))
        .unwrap_or(false)
}

fn js_json(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

/// Page-side dispatcher: sessionStorage fallback + CustomEvent, loopback only.
pub fn dispatch_script(path: &str, request_id: &str) -> String {
    format!(
        r#"(function(){{try{{
var d={{path:{path},requestId:{rid},source:"desktop"}};
var loc=window.location;
if(loc.protocol!=="http:"&&loc.protocol!=="https:")return;
var h=loc.hostname;
if(h!=="127.0.0.1"&&h!=="localhost"&&h!=="::1"&&h!=="[::1]")return;
try{{sessionStorage.setItem("__aiti_pending_open_file__",JSON.stringify(d));}}catch(e){{}}
try{{window.dispatchEvent(new CustomEvent("pi-web:open-file",{{detail:d}}));}}catch(e){{}}
}}catch(e){{}}}})();"#,
        path = js_json(path),
        rid = js_json(request_id)
    )
}

/// Tell the launcher home page about a pending file over its /api/open-file route.
pub fn home_sync_script(path: &str, request_id: &str) -> String {
    format!(
        r#"(function(){{try{{
var loc=window.location;
if(loc.protocol!=="http:"&&loc.protocol!=="https:")return;
if(!/\/api\/open-file$/.test(loc.pathname)){{
  fetch("api/open-file",{{method:"POST",headers:{{"content-type":"application/json"}},body:JSON.stringify({{path:{path},requestId:{rid}}})}}).catch(function(){{}});
}}
}}catch(e){{}}}})();"#,
        path = js_json(path),
        rid = js_json(request_id)
    )
}

fn same_home(current: &str, home: &str) -> bool {
    let (Ok(c), Ok(h)) = (Url::parse(current), Url::parse(home)) else {
        return false;
    };
    c.scheme() == h.scheme()
        && c.host_str() == h.host_str()
        && c.port_or_known_default() == h.port_or_known_default()
        && c.path().starts_with(h.path())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingOpenFile {
    pub path: String,
    pub request_id: String,
}

/// Shared open-file state for the window / launcher threads.
pub struct OpenFileHost {
    pending: Mutex<Option<PendingOpenFile>>,
    url: Mutex<String>,
    local_fs: Mutex<bool>,
    window: Mutex<Option<WebviewWindow>>,
    home_slot: Mutex<Option<Arc<Mutex<Option<String>>>>>,
    generation: AtomicU64,
}

impl OpenFileHost {
    pub fn new() -> Self {
        Self {
            pending: Mutex::new(None),
            url: Mutex::new(String::new()),
            local_fs: Mutex::new(false),
            window: Mutex::new(None),
            home_slot: Mutex::new(None),
            generation: AtomicU64::new(0),
        }
    }

    /// Share the launcher URL slot with the app-launch reader (it fills it when
    /// the launcher emits its `launcher` event).
    pub fn bind_home(&self, slot: Arc<Mutex<Option<String>>>) {
        *self.home_slot.lock().unwrap() = Some(slot);
    }

    fn home_url(&self) -> Option<String> {
        let slot = self.home_slot.lock().unwrap().clone()?;
        let value = slot.lock().unwrap().clone();
        value
    }

    pub fn set_window(&self, window: WebviewWindow) {
        *self.window.lock().unwrap() = Some(window);
    }

    /// Record the current page after a navigation. `local_fs` is the launcher's
    /// authoritative filesystem-sharing verdict (never inferred from loopback).
    pub fn set_target(self: &Arc<Self>, url: &str, local_fs: bool) {
        *self.url.lock().unwrap() = url.to_string();
        *self.local_fs.lock().unwrap() = local_fs;
        if local_fs {
            self.attempt();
        }
    }

    /// Accept a new pending file request (validated) and try to deliver it now.
    pub fn request(self: &Arc<Self>, raw_path: &str, request_id: Option<&str>) {
        let path = match validate_path(raw_path) {
            Ok(p) => p,
            Err(error) => {
                eprintln!("aiti-desktop-widget: ignored open-file: {error}");
                crate::emit_value(json!({ "t": "open-file-error", "error": error }));
                return;
            }
        };
        let request_id = request_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(new_request_id);
        *self.pending.lock().unwrap() = Some(PendingOpenFile {
            path: path.clone(),
            request_id: request_id.clone(),
        });
        self.generation.fetch_add(1, Ordering::SeqCst);
        let window = self.window.lock().unwrap().clone();
        if let Some(win) = &window {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
        }
        let url = self.url.lock().unwrap().clone();
        let local_fs = *self.local_fs.lock().unwrap();
        if local_fs {
            self.attempt();
            return;
        }
        // Non-sharing page (remote instance, Docker/WSL, or the launcher home):
        // never inject into a remote page. Go back to the launcher home so the
        // user can pick a local instance; the home page shows the pending banner.
        if let Some(home) = self.home_url() {
            if !url.is_empty() && !same_home(&url, &home) {
                if let (Some(win), Ok(parsed)) = (&window, Url::parse(&home)) {
                    let _ = win.navigate(parsed);
                    self.set_target(&home, false);
                }
                self.sync_home(&path, &request_id);
            } else if let Some(win) = &window {
                // Home page already visible: tell its server-side pending state.
                let _ = win.eval(&home_sync_script(&path, &request_id));
            }
        }
    }

    fn sync_home(self: &Arc<Self>, path: &str, request_id: &str) {
        let Some(window) = self.window.lock().unwrap().clone() else {
            return;
        };
        let script = home_sync_script(path, request_id);
        let generation = self.generation.load(Ordering::SeqCst);
        let host = Arc::clone(self);
        std::thread::spawn(move || {
            for delay in [900u64, 1600, 2600] {
                std::thread::sleep(Duration::from_millis(delay));
                if host.generation.load(Ordering::SeqCst) != generation {
                    return;
                }
                let _ = window.eval(&script);
            }
        });
    }

    /// Inject the dispatcher into the current page when it is a `localFs` page.
    /// The eval may land before the new document exists (the launcher emits
    /// navigate before the page loads), so it retries a few times; the pending
    /// request is cleared after the last attempt (sessionStorage already holds
    /// the payload for slow hydration).
    pub fn attempt(self: &Arc<Self>) {
        let Some(window) = self.window.lock().unwrap().clone() else {
            return;
        };
        let Some(pending) = self.pending.lock().unwrap().clone() else {
            return;
        };
        if !*self.local_fs.lock().unwrap() {
            return;
        }
        let url = self.url.lock().unwrap().clone();
        if !is_loopback_url(&url) {
            return;
        }
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let host = Arc::clone(self);
        let wanted = pending.clone();
        std::thread::spawn(move || {
            let script = dispatch_script(&wanted.path, &wanted.request_id);
            for delay in [800u64, 1200, 2500, 4000] {
                std::thread::sleep(Duration::from_millis(delay));
                if host.generation.load(Ordering::SeqCst) != generation {
                    return;
                }
                {
                    let pending_now = host.pending.lock().unwrap();
                    if pending_now.as_ref() != Some(&wanted) {
                        return;
                    }
                }
                if !*host.local_fs.lock().unwrap() {
                    return;
                }
                let _ = window.eval(&script);
            }
            let mut slot = host.pending.lock().unwrap();
            if slot.as_ref() == Some(&wanted) {
                *slot = None;
            }
        });
    }
}

impl Default for OpenFileHost {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_rejects_non_target_names_and_missing_files() {
        assert!(validate_path("relative.ppt.html").is_err());
        assert!(validate_path("").is_err());
        let dir = std::env::temp_dir();
        let other = dir.join(format!("aiti-widget-other-{}.html", std::process::id()));
        std::fs::write(&other, "<html></html>").unwrap();
        assert!(validate_path(other.to_string_lossy().as_ref()).is_err());
        let _ = std::fs::remove_file(&other);
    }

    #[test]
    fn validate_accepts_target_names() {
        let dir = std::env::temp_dir();
        let deck = dir.join(format!("aiti-widget-deck-{}.ppt.html", std::process::id()));
        std::fs::write(&deck, "<!-- aiti-ppt-deck:1 -->\n<!DOCTYPE html>").unwrap();
        assert_eq!(
            validate_path(deck.to_string_lossy().as_ref()).unwrap(),
            deck.to_string_lossy()
        );
        let scene = dir.join(format!("aiti-widget-scene-{}", std::process::id()));
        std::fs::create_dir_all(&scene).unwrap();
        let scene_file = scene.join("scene.json");
        std::fs::write(&scene_file, "{}").unwrap();
        assert!(validate_path(scene_file.to_string_lossy().as_ref()).is_ok());
        let _ = std::fs::remove_dir_all(&scene);
        let _ = std::fs::remove_file(&deck);
    }

    #[test]
    fn dispatch_script_embeds_json_safe_values_and_loopback_guard() {
        let script = dispatch_script("/tmp/a\"b.ppt.html", "req-1");
        assert!(script.contains("sessionStorage.setItem(\"__aiti_pending_open_file__\""));
        assert!(script.contains("pi-web:open-file"));
        assert!(script.contains("127.0.0.1"));
        assert!(script.contains("/tmp/a\\\"b.ppt.html"));
    }

    #[test]
    fn loopback_host_detection() {
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("::1"));
        assert!(!is_loopback_host("203.0.113.10"));
    }

    #[test]
    fn same_home_matches_origin_and_path_prefix() {
        let home = "http://127.0.0.1:4000/t/abc/?lang=en";
        assert!(same_home("http://127.0.0.1:4000/t/abc/", home));
        assert!(same_home("http://127.0.0.1:4000/t/abc/?lang=zh", home));
        assert!(!same_home("http://127.0.0.1:30142/", home));
        assert!(!same_home("https://example.com/", home));
    }
}
