//! `--app` support: start the launcher on the machine's Node or Bun and turn
//! its stdout protocol into window navigations.
//!
//! The shell has no JavaScript engine to run the launcher itself, so it finds
//! one on the system (the same places the launcher searches), starts the fixed
//! entry from app.json, and reads one JSON object per line:
//!   {"t":"launcher","url":…}  the home UI is up → navigate there
//!   {"t":"navigate","url":…}  entering an instance → navigate the same window
//!   {"t":"home"}            back to the launcher
//! Everything else is forwarded to the shell's own stdout. When no runtime
//! exists, the entry cannot start, or nothing arrives in time, the window shows
//! the fallback page served over loopback HTTP (never `file://`).

use crate::app_manifest::ResolvedApp;
use crate::local_server;
use crate::open_file::OpenFileHost;
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Manager, Url, WebviewWindow};

/// How long the window may wait for the launcher's first URL.
const FIRST_URL_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeKind {
    Node,
    Bun,
}

impl RuntimeKind {
    pub fn label(self) -> &'static str {
        match self {
            RuntimeKind::Node => "node",
            RuntimeKind::Bun => "bun",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Runtime {
    pub kind: RuntimeKind,
    pub bin: PathBuf,
}

/// The directories a desktop session may have a runtime in, beyond PATH:
/// Bun's install dir and the user's local bin (where an npm --prefix install goes).
pub fn runtime_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    match std::env::var_os("BUN_INSTALL") {
        Some(bun) => dirs.push(PathBuf::from(bun).join("bin")),
        None => {
            if let Some(home) = &home {
                dirs.push(PathBuf::from(home).join(".bun").join("bin"));
            }
        }
    }
    if let Some(home) = &home {
        dirs.push(PathBuf::from(home).join(".local").join("bin"));
    }
    dirs
}

/// Node first (the launcher is a Node ESM app that also runs on Bun), then Bun.
/// Windows only trusts real executables: a `.cmd` shim cannot be a runtime.
pub fn find_runtime(dirs: &[PathBuf]) -> Option<Runtime> {
    let names: &[(&str, RuntimeKind)] = &[("node", RuntimeKind::Node), ("bun", RuntimeKind::Bun)];
    for (name, kind) in names {
        for dir in dirs {
            let candidate = if cfg!(windows) {
                dir.join(format!("{name}.exe"))
            } else {
                dir.join(name)
            };
            if candidate.is_file() {
                return Some(Runtime {
                    kind: *kind,
                    bin: candidate,
                });
            }
        }
    }
    None
}

pub enum Nav {
    Url {
        url: String,
        local_fs: bool,
    },
    Home,
    /// A second launch asked the existing window to come forward.
    Show,
    /// The launcher forwarded a pending local file (home topology stdout event).
    OpenFile {
        path: String,
        request_id: String,
    },
    /// The launcher process ended with this exit code.
    Exited(i32),
}

/// The launcher child plus the channels the window side listens on.
pub struct AppWindow {
    pub initial_url: String,
    pub launcher_url: Arc<Mutex<Option<String>>>,
    pub child: Arc<Mutex<Option<Child>>>,
    rx: Receiver<Nav>,
    /// Bumped on every navigation so delayed injections stop when the page changes.
    generation: Arc<AtomicU64>,
    pub app: Arc<ResolvedApp>,
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// The page shown while the launcher starts.
fn starting_page(app: &ResolvedApp) -> String {
    let name = if app.manifest.name.is_empty() {
        "pi-web"
    } else {
        &app.manifest.name
    };
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><title>{name}</title>
<style>html,body{{height:100%;margin:0}}body{{display:grid;place-items:center;font:15px system-ui,"Noto Sans CJK SC",sans-serif;background:#14181d;color:#e6e8eb}}
.m{{text-align:center}}.s{{width:22px;height:22px;border-radius:50%;border:2px solid #2c333b;border-top-color:#60a5fa;animation:r 1s linear infinite;margin:0 auto 14px}}@keyframes r{{to{{transform:rotate(360deg)}}}}
.d{{color:#9aa3ad;font-size:12px;margin-top:6px}}</style></head>
<body><div class="m"><div class="s"></div><div>Starting {name}…</div><div class="d">{entry}</div></div></body></html>"#,
        name = escape_html(name),
        entry = escape_html(&app.entry.display().to_string()),
    )
}

/// The fallback page: app.json's own, or a built-in explanation when it has none.
pub fn fallback_url(app: &ResolvedApp, reason: &str, detail: &str) -> String {
    let url = fallback_page(app, reason, detail);
    crate::emit_value(serde_json::json!({ "t": "fallback", "url": url, "reason": reason }));
    url
}

fn fallback_page(app: &ResolvedApp, reason: &str, detail: &str) -> String {
    if let Some(path) = &app.fallback {
        if let Ok(page) = local_server::start_page(
            path.to_str().unwrap_or_default(),
            Some(app.dir.to_str().unwrap_or_default()),
        ) {
            let sep = if page.url.contains('?') { '&' } else { '?' };
            // The page may localize itself; the shell only forwards the key it resolved.
            let lang = app
                .manifest
                .i18n
                .resolved_lang(tauri_plugin_os::locale().as_deref());
            return format!(
                "{}{sep}reason={}&error={}&lang={}",
                page.url,
                urlencode(reason),
                urlencode(detail),
                urlencode(&lang)
            );
        }
    }
    let html = format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><title>pi-web</title>
<style>html,body{{height:100%;margin:0}}body{{display:grid;place-items:center;font:15px/1.6 system-ui,"Noto Sans CJK SC",sans-serif;background:#14181d;color:#e6e8eb}}
.m{{max-width:620px;padding:24px}}h1{{font-size:18px;margin:0 0 10px}}code{{background:#1d2228;border:1px solid #2c333b;border-radius:6px;padding:1px 6px}}
.d{{color:#9aa3ad;font-size:12px}}.p{{margin-top:14px}}li{{margin:4px 0}}</style></head>
<body><div class="m"><h1>pi-web cannot start its launcher</h1>
<p class="p">Reason: <code>{reason}</code> {detail}</p>
<p class="p">The desktop app needs <b>Node.js</b> or <b>Bun</b> on this machine:</p>
<ul>
<li>Linux: <code>sudo apt install nodejs npm</code> or <code>curl -fsSL https://bun.sh/install | bash</code></li>
<li>macOS: <code>brew install node</code> or <code>brew install bun</code></li>
<li>Windows: <code>winget install OpenJS.NodeJS.LTS</code> or <code>winget install Oven-sh.Bun</code></li>
</ul>
<p class="p">Then close this window and open the app again. app.json: <code>{path}</code></p>
<p class="d">pi-web desktop shell</p></div></body></html>"#,
        reason = escape_html(reason),
        detail = escape_html(detail),
        path = escape_html(&app.path.display().to_string()),
    );
    local_server::start_text(&html)
        .map(|page| page.url)
        .unwrap_or_else(|_| "about:blank".to_string())
}

/// The little "back to the launcher" affordance injected into every instance
/// page (local or remote). It is a plain link to the launcher URL, so it needs
/// no Tauri capability and works on remote pages too; the shell tray offers the
/// same way back for pages that hide it.
pub fn home_button_script(launcher_url: &str) -> String {
    let href = serde_json::to_string(launcher_url).unwrap_or_else(|_| "\"/\"".to_string());
    // Draggable launcher pill (the FAB pattern from the devtools inject): icon
    // only, tooltip shows the name, pointer-drag to move, snap to the nearest
    // side, position persisted per origin. A plain click still navigates home.
    format!(
        r#"(function () {{
  var HOME = {href};
  var KEY = '__aiti_launcher_home_pos__';
  function add() {{
    if (document.getElementById('__aiti_launcher_home')) return;
    var b = document.createElement('button');
    b.id = '__aiti_launcher_home';
    b.textContent = '⌂';
    // Tooltip follows the browser language (same i18n spirit as the home UI):
    // exact match, then traditional-Chinese variants, then the language base.
    var LABELS = {{ zh: '启动器', 'zh-hant': '啟動器', ja: 'ランチャー', ko: '런처', de: 'Launcher', fr: 'Lanceur', es: 'Lanzador', pt: 'Iniciador', ru: 'Лаунчер' }};
    var tag = (navigator.language || 'en').toLowerCase();
    var base = tag.split('-')[0];
    var label = LABELS[tag]
      || (base === 'zh' && /hant|tw|hk|mo/.test(tag) ? LABELS['zh-hant'] : null)
      || LABELS[base]
      || 'Launcher';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.style.cssText = 'position:fixed;z-index:2147483647;width:30px;height:30px;border-radius:50%;background:rgba(20,24,29,.82);color:#e6e8eb;font:14px system-ui,sans-serif;border:1px solid rgba(255,255,255,.2);box-shadow:0 4px 14px rgba(0,0,0,.3);opacity:.8;cursor:grab;padding:0;line-height:1;display:flex;align-items:center;justify-content:center;user-select:none;-webkit-user-select:none;touch-action:none';
    (document.body || document.documentElement).appendChild(b);
    var pos = {{ left: 12, bottom: 12 }};
    try {{ var saved = JSON.parse(localStorage.getItem(KEY)); if (saved && isFinite(saved.left)) pos = saved; }} catch (e) {{}}
    function apply() {{ b.style.left = pos.left + 'px'; b.style.bottom = pos.bottom + 'px'; b.style.top = 'auto'; b.style.right = 'auto'; }}
    apply();
    var drag = null;
    b.addEventListener('pointerdown', function (e) {{
      if (e.button !== 0) return;
      var r = b.getBoundingClientRect();
      drag = {{ sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false }};
      b.setPointerCapture(e.pointerId);
      e.preventDefault();
    }});
    b.addEventListener('pointermove', function (e) {{
      if (!drag) return;
      var dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
      if (!drag.moved) {{ drag.moved = true; b.style.cursor = 'grabbing'; }}
      b.style.left = Math.round(drag.ox + dx) + 'px';
      b.style.top = Math.round(drag.oy + dy) + 'px';
      b.style.bottom = 'auto'; b.style.right = 'auto';
    }});
    b.addEventListener('pointerup', function (e) {{
      if (!drag) return;
      var wasDrag = drag.moved;
      drag = null;
      b.style.cursor = 'grab';
      try {{ b.releasePointerCapture(e.pointerId); }} catch (err) {{}}
      if (!wasDrag) {{ window.location.href = HOME; return; }}
      var r = b.getBoundingClientRect();
      var vh = window.innerHeight;
      var top = Math.min(Math.max(8, r.top), Math.max(8, vh - r.height - 8));
      pos = (r.left + r.width / 2 <= window.innerWidth / 2)
        ? {{ left: 12, bottom: Math.round(vh - top - r.height) }}
        : {{ right: 12, bottom: Math.round(vh - top - r.height) }};
      try {{ localStorage.setItem(KEY, JSON.stringify(pos)); }} catch (err) {{}}
      apply();
    }});
    b.addEventListener('pointercancel', function () {{ drag = null; b.style.cursor = 'grab'; }});
  }}
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add); else add();
}})();"#
    )
}

/// Forensic self-dump: per-thread comm/wchan/syscall/kernel-stack so a post-mortem
/// can see which thread the event loop lost and what it is blocked on. A process
/// may always read its own procfs, so this works without gdb or root.
fn dump_thread_states() {
    eprintln!("aiti-desktop-widget: dump: the event loop did not exit; dumping thread states");
    for line in std::fs::read_to_string("/proc/self/status")
        .unwrap_or_default()
        .lines()
    {
        if line.starts_with("State") || line.starts_with("Threads") || line.starts_with("Name") {
            eprintln!("aiti-desktop-widget: dump {line}");
        }
    }
    let Ok(tasks) = std::fs::read_dir("/proc/self/task") else {
        return;
    };
    for entry in tasks.flatten() {
        let tid = entry.file_name().to_string_lossy().to_string();
        let comm = std::fs::read_to_string(entry.path().join("comm")).unwrap_or_default();
        let wchan = std::fs::read_to_string(entry.path().join("wchan")).unwrap_or_default();
        let syscall = std::fs::read_to_string(entry.path().join("syscall")).unwrap_or_default();
        let stack = std::fs::read_to_string(entry.path().join("stack")).unwrap_or_default();
        eprintln!(
            "aiti-desktop-widget: dump task {tid} comm={} wchan={} syscall={} stack={}",
            comm.trim(),
            wchan.trim(),
            syscall.trim(),
            if stack.is_empty() {
                "(unavailable)".to_string()
            } else {
                stack.lines().take(14).collect::<Vec<_>>().join(" | ")
            }
        );
    }
}

fn urlencode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn launcher_command(app: &ResolvedApp, runtime: &Runtime, open_file: Option<&str>) -> Command {
    let mut cmd = Command::new(&runtime.bin);
    // node/bun are console programs: without CREATE_NO_WINDOW a windows GUI
    // process spawning one gets a black console window that lives as long as
    // the launcher does.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if runtime.kind == RuntimeKind::Bun {
        cmd.arg("--bun");
    }
    cmd.arg(&app.entry);
    cmd.args(&app.manifest.launcher.args);
    if let Some(path) = open_file {
        // Home-flow pending file: lets the home page show the banner and guards
        // against the launcher having no shell->launcher stdin channel.
        cmd.arg("--open-file").arg(path);
    }
    for (key, value) in &app.manifest.launcher.env {
        cmd.env(key, value);
    }
    // Marks launcher runs that belong to this shell: bare terminal runs of the
    // launcher (--home without the marker) detach this shell instead of serving
    // a windowless home, so both entry points end up in the same full app.
    cmd.env("PI_WEB_DESKTOP_UNDER_SHELL", "1");
    // The app's resolved UI language (app.json i18n + system locale): the
    // launcher localizes its own pages with it. Generic shell -> launcher handoff.
    cmd.env(
        "AITI_DESKTOP_LANG",
        app.manifest
            .i18n
            .resolved_lang(tauri_plugin_os::locale().as_deref()),
    );
    cmd.current_dir(&app.dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    cmd
}

fn read_launcher(
    stdout: std::process::ChildStdout,
    tx: std::sync::mpsc::Sender<Nav>,
    launcher_url: Arc<Mutex<Option<String>>>,
    child_slot: Arc<Mutex<Option<Child>>>,
) {
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(trimmed) {
                Ok(value) if value.get("t").and_then(Value::as_str) == Some("launcher") => {
                    if let Some(url) = value.get("url").and_then(Value::as_str) {
                        *launcher_url.lock().unwrap() = Some(url.to_string());
                        let _ = tx.send(Nav::Url {
                            url: url.to_string(),
                            local_fs: false,
                        });
                    }
                }
                Ok(value) if value.get("t").and_then(Value::as_str) == Some("navigate") => {
                    if let Some(url) = value.get("url").and_then(Value::as_str) {
                        let local_fs = value
                            .get("localFs")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let _ = tx.send(Nav::Url {
                            url: url.to_string(),
                            local_fs,
                        });
                    }
                }
                Ok(value) if value.get("t").and_then(Value::as_str) == Some("open-file") => {
                    if let Some(path) = value.get("path").and_then(Value::as_str) {
                        let request_id = value
                            .get("requestId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let _ = tx.send(Nav::OpenFile {
                            path: path.to_string(),
                            request_id,
                        });
                    }
                }
                Ok(value) if value.get("t").and_then(Value::as_str) == Some("home") => {
                    let _ = tx.send(Nav::Home);
                }
                Ok(value) if value.get("t").and_then(Value::as_str) == Some("show") => {
                    let _ = tx.send(Nav::Show);
                }
                _ => crate::emit_line(trimmed),
            }
        }
        // Reap it here: the exit code decides whether the window closes
        // (single-instance hand-off, exit 0) or shows the fallback page.
        let code = child_slot
            .lock()
            .unwrap()
            .take()
            .and_then(|mut child| child.wait().ok())
            .map(|status| status.code().unwrap_or(1))
            .unwrap_or(1);
        let _ = tx.send(Nav::Exited(code));
    });
}

/// Resolve app.json, pick a runtime, start the launcher and return what the
/// window needs. Never fails: a problem becomes a fallback page.
pub fn prepare(app_path: &str, dirs: &[PathBuf], open_file: Option<&str>) -> AppWindow {
    let launcher_url = Arc::new(Mutex::new(None));
    let child_slot = Arc::new(Mutex::new(None));
    let (tx, rx) = channel();
    let app = match crate::app_manifest::load(app_path) {
        Ok(app) => app,
        Err(error) => {
            eprintln!("aiti-desktop-widget: {error}");
            let placeholder = ResolvedApp {
                manifest: crate::app_manifest::AppManifest {
                    schema: 1,
                    name: "pi-web".into(),
                    icon: String::new(),
                    launcher: crate::app_manifest::Launcher {
                        entry: String::new(),
                        args: vec![],
                        env: Default::default(),
                    },
                    fallback: String::new(),
                    window: None,
                    i18n: Default::default(),
                },
                entry: PathBuf::new(),
                fallback: None,
                dir: PathBuf::from("."),
                path: PathBuf::from(app_path),
            };
            let url = fallback_url(&placeholder, "invalid-app-json", &error);
            return AppWindow {
                initial_url: url,
                launcher_url,
                child: child_slot,
                rx,
                generation: Arc::new(AtomicU64::new(0)),
                app: Arc::new(placeholder),
            };
        }
    };
    let app = Arc::new(app);
    let runtime = find_runtime(dirs);
    let Some(runtime) = runtime else {
        let url = fallback_url(&app, "no-runtime", "No Node.js or Bun was found.");
        return AppWindow {
            initial_url: url,
            launcher_url,
            child: child_slot,
            rx,
            generation: Arc::new(AtomicU64::new(0)),
            app,
        };
    };
    let mut command = launcher_command(&app, &runtime, open_file);
    match command.spawn() {
        Ok(mut child) => {
            eprintln!(
                "aiti-desktop-widget: launcher {} ({}) pid {}",
                app.entry.display(),
                runtime.kind.label(),
                child.id()
            );
            // The child goes into the slot before its output is read: the reader
            // reaps it on EOF and must never find an empty slot (that would read as
            // a failed exit and leave the window on the fallback page).
            let stdout = child.stdout.take();
            *child_slot.lock().unwrap() = Some(child);
            match stdout {
                Some(stdout) => read_launcher(stdout, tx, launcher_url.clone(), child_slot.clone()),
                None => {
                    let _ = tx.send(Nav::Exited(1));
                }
            }
            let url = local_server::start_text(&starting_page(&app))
                .map(|page| page.url)
                .unwrap_or_else(|_| "about:blank".to_string());
            AppWindow {
                initial_url: url,
                launcher_url,
                child: child_slot,
                rx,
                generation: Arc::new(AtomicU64::new(0)),
                app,
            }
        }
        Err(error) => {
            let url = fallback_url(&app, "launcher-failed", &error.to_string());
            AppWindow {
                initial_url: url,
                launcher_url,
                child: child_slot,
                rx,
                generation: Arc::new(AtomicU64::new(0)),
                app,
            }
        }
    }
}

impl AppWindow {
    /// Start acting on the launcher's output once the window exists.
    /// A window attaches once; the child handle stays on the AppWindow so the
    /// run loop can still kill the launcher when the shell exits.
    pub fn attach(self, window: WebviewWindow, open_file: Arc<OpenFileHost>) {
        let rx_owner = self.rx;
        let launcher_url = self.launcher_url.clone();
        let generation = self.generation.clone();
        let app = self.app.clone();
        std::thread::spawn(move || {
            let mut shown = false;
            let deadline = Instant::now() + FIRST_URL_TIMEOUT;
            loop {
                let timeout = if shown {
                    Duration::from_secs(3600)
                } else {
                    deadline.saturating_duration_since(Instant::now())
                };
                match rx_owner.recv_timeout(timeout) {
                    Ok(Nav::Url { url, local_fs }) => {
                        shown = true;
                        if let Ok(parsed) = Url::parse(&url) {
                            let _ = window.navigate(parsed.clone());
                            open_file.set_target(&url, local_fs);
                            crate::emit_value(serde_json::json!({ "t": "navigated", "url": url }));
                            // Not the launcher itself: leave a way back on the page.
                            // The eval may land before the new document exists, so it
                            // is retried a few times, stopping as soon as the page
                            // changes again (generation).
                            let home = launcher_url.lock().unwrap().clone();
                            let my_generation = generation.fetch_add(1, Ordering::SeqCst) + 1;
                            if let Some(home) = home {
                                if home != url {
                                    let retry_window = window.clone();
                                    let retry_generation = generation.clone();
                                    let retry_home = home.clone();
                                    std::thread::spawn(move || {
                                        for delay in [800u64, 1200, 2500, 4000] {
                                            std::thread::sleep(Duration::from_millis(delay));
                                            if retry_generation.load(Ordering::SeqCst)
                                                != my_generation
                                            {
                                                return;
                                            }
                                            let _ =
                                                retry_window.eval(&home_button_script(&retry_home));
                                        }
                                    });
                                    crate::emit_value(
                                        serde_json::json!({ "t": "home-button", "url": home }),
                                    );
                                }
                            }
                        }
                    }
                    Ok(Nav::Show) => {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                    Ok(Nav::Home) => {
                        let home = launcher_url.lock().unwrap().clone();
                        if let Some(home) = home {
                            if let Ok(parsed) = Url::parse(&home) {
                                let _ = window.navigate(parsed);
                            }
                            open_file.set_target(&home, false);
                        }
                    }
                    Ok(Nav::OpenFile { path, request_id }) => {
                        open_file.request(&path, Some(&request_id));
                    }
                    Ok(Nav::Exited(code)) => {
                        if !shown && code == 0 {
                            // The launcher found the app already open (single
                            // instance) and handed off to that window: this one
                            // has nothing to show.
                            // app.exit, not window.close(): close-to-tray would
                            // only hide this second window and the process would
                            // stay alive with nothing to show. A watchdog makes
                            // the exit unconditional: the launcher is gone and the
                            // pi-web servers are detached, so there is nothing left
                            // to tear down if the event loop does not act in time.
                            window.app_handle().exit(0);
                            std::thread::spawn(|| {
                                std::thread::sleep(Duration::from_secs(2));
                                // Evidence before the hard exit: keep the forensic dump
                                // (which thread the event loop lost and its blocked
                                // syscall) so the rare non-exit finally leaves a trace.
                                dump_thread_states();
                                std::process::exit(0);
                            });
                            break;
                        }
                        if !shown {
                            let url = fallback_url(
                                &app,
                                "launcher-exited",
                                "The launcher exited before it was ready.",
                            );
                            if let Ok(parsed) = Url::parse(&url) {
                                let _ = window.navigate(parsed);
                            }
                        }
                        break;
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        if shown {
                            continue;
                        }
                        let url = fallback_url(
                            &app,
                            "launcher-timeout",
                            "The launcher did not answer in time.",
                        );
                        crate::emit_value(serde_json::json!({ "t": "fallback", "url": url }));
                        if let Ok(parsed) = Url::parse(&url) {
                            let _ = window.navigate(parsed);
                        }
                        shown = true;
                    }
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
        });
    }
}

/// Stop the launcher child (the servers it started are detached and stay).
pub fn kill_launcher(child: &Arc<Mutex<Option<Child>>>) {
    if let Some(mut child) = child.lock().unwrap().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Single-instance slot probe for the shell (entry-point mode): if a launcher
/// already holds the slot, hand it a "show" and return true — the window is
/// being brought to the front by the existing instance, and this shell must
/// not open (it would flash the starting page while the hand-off finishes).
///
/// The endpoint layout mirrors pi-web-desktop/src/single-instance.mjs; keep
/// the two in sync. Overly long unix paths (the launcher's hashed tmpdir
/// fallback) are not probed and simply return false.
pub fn show_existing_instance(title: &str, open_file: Option<(&str, &str)>) -> bool {
    let key: String = title
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let key = truncate_at_char_boundary(&key, 64);
    if std::env::var_os("PI_WEB_DESKTOP_UNDER_SHELL").is_some() {
        return false; // this run was spawned by a shell — it owns the window flow
    }
    let message = match open_file {
        Some((path, request_id)) => serde_json::json!({
            "cmd": "open-file",
            "path": path,
            "requestId": request_id
        })
        .to_string(),
        None => "{\"cmd\":\"show\"}".to_string(),
    };
    match std::env::var("OS") {
        Ok(os) if os == "Windows_NT" => {
            let pipe = format!(r"\\.\pipe\pi-web-desktop-{}", key);
            handoff_show(&pipe, false, &message)
        }
        _ => {
            let Some(state_home) = std::env::var_os("XDG_STATE_HOME")
                .map(PathBuf::from)
                .or_else(|| {
                    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("state"))
                })
            else {
                return false;
            };
            let path = state_home
                .join("pi-web-desktop")
                .join("instances")
                .join(format!("{}.sock", key));
            if path.as_os_str().len() < 100 {
                handoff_show(&path.to_string_lossy(), true, &message)
            } else {
                false
            }
        }
    }
}

fn truncate_at_char_boundary(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

#[cfg(unix)]
fn handoff_show(endpoint: &str, _is_socket: bool, message: &str) -> bool {
    use std::io::{Read, Write};
    let Ok(mut stream) = std::os::unix::net::UnixStream::connect(endpoint) else {
        return false;
    };
    let line = format!("{message}\n");
    let _ = stream.write_all(line.as_bytes());
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
    let mut ack = String::new();
    let _ = stream.read_to_string(&mut ack);
    ack.contains("\"ok\"")
}

#[cfg(windows)]
fn handoff_show(endpoint: &str, _is_socket: bool, message: &str) -> bool {
    use std::io::{Read, Write};
    let Ok(mut pipe) = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(endpoint)
    else {
        return false;
    };
    let line = format!("{message}\n");
    let _ = pipe.write_all(line.as_bytes());
    let mut ack = String::new();
    let _ = pipe.read_to_string(&mut ack);
    ack.contains("\"ok\"")
}
