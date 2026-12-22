//! `app.json` — what the shell starts when it is the entry point.
//!
//! The desktop icon runs the shell (`aiti-desktop-widget --app app.json`), and
//! the manifest says how: which launcher entry to run, with which fixed
//! arguments and environment, and which page to show when that is impossible
//! (no Node/Bun, a broken entry). The shell has no JS engine of its own; the
//! launcher and pi-web run on the machine's Node or Bun, like Electron apps run
//! on their bundled one.
//!
//! Trust boundaries: the manifest comes from a trusted location (the deb
//! installs it root-owned; a user override is the user's own file), so it may
//! name an entry. It may not run through a shell, and its environment keys are
//! limited to the pi-web / aiti / XDG / locale families.

use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The only schema this shell understands.
pub const APP_SCHEMA: u32 = 1;

fn default_schema() -> u32 {
    APP_SCHEMA
}

#[derive(Debug, Clone, Deserialize)]
pub struct Launcher {
    /// The launcher script (relative to app.json's directory, or absolute).
    pub entry: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct WindowDefaults {
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub title: Option<String>,
}

/// UI strings by language key, declared by app.json. The shell knows no
/// language itself: it resolves the best key for the system locale and looks
/// the tray labels up here (English defaults when a manifest declares none).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct I18n {
    /// "auto" (system locale) or one of `labels`' keys.
    #[serde(default)]
    pub lang: String,
    /// language key -> flat label map (trayShow / trayHide / trayLauncher / trayQuit).
    #[serde(default)]
    pub labels: BTreeMap<String, BTreeMap<String, String>>,
}

impl I18n {
    /// The language key for this system locale (see `crate::lang::resolve`).
    pub fn resolved_lang(&self, system: Option<&str>) -> String {
        let available: Vec<String> = self.labels.keys().cloned().collect();
        crate::lang::resolve(Some(self.lang.as_str()), system, &available)
    }

    /// Tray labels for the resolved language; a missing entry keeps the
    /// shell's English default.
    pub fn tray_labels(&self, system: Option<&str>) -> crate::lang::TrayLabels {
        let lang = self.resolved_lang(system);
        let table = self.labels.get(&lang);
        let get = |key: &str, default: &str| -> String {
            table
                .and_then(|t| t.get(key))
                .map(|v| v.trim().chars().take(64).collect::<String>())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| default.to_string())
        };
        crate::lang::TrayLabels {
            show: get("trayShow", "Show"),
            hide: get("trayHide", "Hide"),
            launcher: get("trayLauncher", "Launcher"),
            quit: get("trayQuit", "Quit"),
            lang,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct AppManifest {
    #[serde(default = "default_schema")]
    pub schema: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub icon: String,
    pub launcher: Launcher,
    /// HTML shown when the launcher cannot start (served over loopback HTTP).
    #[serde(default)]
    pub fallback: String,
    #[serde(default)]
    pub window: Option<WindowDefaults>,
    /// UI language and label dictionaries (optional; the shell is English-only without them).
    #[serde(default)]
    pub i18n: I18n,
}

/// A validated manifest with its paths resolved.
#[derive(Debug, Clone)]
pub struct ResolvedApp {
    pub manifest: AppManifest,
    pub entry: PathBuf,
    pub fallback: Option<PathBuf>,
    pub dir: PathBuf,
    pub path: PathBuf,
}

/// Environment variables the manifest may set: pi-web / aiti configuration,
/// XDG layout and locale. Anything else (PATH, HOME, LD_PRELOAD, NODE_OPTIONS…)
/// is refused.
pub fn allowed_env_key(key: &str) -> bool {
    [
        "PI_WEB_", "AITI_", "XDG_", "LC_ALL", "LC_CTYPE", "LANG", "TZ",
    ]
    .iter()
    .any(|prefix| key == *prefix || (prefix.ends_with('_') && key.starts_with(prefix)))
}

fn no_nul(label: &str, value: &str) -> Result<(), String> {
    if value.contains('\0') {
        return Err(format!("{label} contains a NUL byte"));
    }
    Ok(())
}

/// Resolve `value` against `base` and require an existing file.
fn existing_file(base: &Path, value: &str, label: &str) -> Result<PathBuf, String> {
    let raw = Path::new(value);
    let path = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        base.join(raw)
    };
    let canonical = plain_path(
        std::fs::canonicalize(&path)
            .map_err(|e| format!("{label} {raw:?} cannot be opened: {e}"))?,
    );
    if !canonical.is_file() {
        return Err(format!("{label} {raw:?} is not a file"));
    }
    Ok(canonical)
}

/// Parse and validate an `app.json`. `base` is its directory (the manifest is
/// expected to sit there; every relative path is resolved against it).
pub fn parse(text: &str, path: &Path) -> Result<ResolvedApp, String> {
    let manifest: AppManifest =
        serde_json::from_str(text).map_err(|e| format!("invalid app.json: {e}"))?;
    if manifest.schema > APP_SCHEMA {
        return Err(format!(
            "app.json schema {} is newer than supported ({}); update the desktop shell",
            manifest.schema, APP_SCHEMA
        ));
    }
    let dir = path
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| format!("app.json path {path:?} has no directory"))?;
    if manifest.launcher.entry.trim().is_empty() {
        return Err("app.json: launcher.entry is required".to_string());
    }
    no_nul("launcher.entry", &manifest.launcher.entry)?;
    for arg in &manifest.launcher.args {
        no_nul("launcher.args[]", arg)?;
    }
    for (key, value) in &manifest.launcher.env {
        if !allowed_env_key(key) {
            return Err(format!("app.json: launcher.env key {key:?} is not allowed"));
        }
        no_nul("launcher.env value", value)?;
    }
    no_nul("i18n.lang", &manifest.i18n.lang)?;
    for (lang, table) in &manifest.i18n.labels {
        no_nul("i18n language key", lang)?;
        for (key, value) in table {
            no_nul("i18n label key", key)?;
            no_nul("i18n label", value)?;
        }
    }
    let entry = existing_file(&dir, manifest.launcher.entry.trim(), "launcher.entry")?;
    let fallback = if manifest.fallback.trim().is_empty() {
        None
    } else {
        Some(existing_file(&dir, manifest.fallback.trim(), "fallback")?)
    };
    Ok(ResolvedApp {
        manifest,
        entry,
        fallback,
        dir,
        path: path.to_path_buf(),
    })
}

/// Load `app.json` from disk.
/// canonicalize() without the `\\?\` verbatim prefix. Rust's canonicalize
/// returns extended-length paths on Windows; Node.js (24.x) fails to resolve
/// such a path as its main script (realpathSync: EISDIR on "C:"), so paths
/// handed to child processes go through here.
pub fn plain_path(path: std::path::PathBuf) -> std::path::PathBuf {
    let text = path.as_os_str().to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return std::path::PathBuf::from(format!(r"\\{}", rest));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return std::path::PathBuf::from(rest.to_string());
    }
    path
}

pub fn load(path: &str) -> Result<ResolvedApp, String> {
    let p =
        std::fs::canonicalize(path).map_err(|e| format!("cannot open app.json {path:?}: {e}"))?;
    let text =
        std::fs::read_to_string(&p).map_err(|e| format!("cannot read app.json {path:?}: {e}"))?;
    parse(&text, &p)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Temp(PathBuf);
    impl Temp {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "aiti-app-manifest-{}-{}",
                std::process::id(),
                name
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Temp(dir)
        }
        fn write(&self, rel: &str, content: &str) -> PathBuf {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, content).unwrap();
            p
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn manifest(entry: &str, extra: &str) -> String {
        format!(
            r#"{{"schema":1,"launcher":{{"entry":"{entry}","args":["--home"]{extra}}},"fallback":"fallback.html","window":{{"width":1100}}}}"#
        )
    }

    #[test]
    fn a_relative_entry_and_fallback_resolve_against_the_manifest_dir() {
        let t = Temp::new("ok");
        let entry = t.write("bin/pi-web-desktop.mjs", "// entry\n");
        t.write("fallback.html", "<html></html>");
        let path = t.write("app.json", &manifest("bin/pi-web-desktop.mjs", ""));
        let app = load(path.to_str().unwrap()).unwrap();
        assert_eq!(app.entry, plain_path(std::fs::canonicalize(entry).unwrap()));
        assert_eq!(app.manifest.launcher.args, vec!["--home".to_string()]);
        assert!(app.fallback.is_some());
        assert_eq!(app.manifest.window.unwrap().width, Some(1100.0));
    }

    #[test]
    fn an_absolute_entry_is_accepted() {
        let t = Temp::new("abs");
        let entry = t.write("elsewhere/entry.mjs", "x");
        t.write("fallback.html", "<html></html>");
        let path = t.write("app.json", &manifest(entry.to_str().unwrap(), ""));
        assert!(load(path.to_str().unwrap()).is_ok());
    }

    #[test]
    fn a_missing_entry_is_an_error_with_the_path() {
        let t = Temp::new("missing");
        let path = t.write("app.json", &manifest("bin/nope.mjs", ""));
        let err = load(path.to_str().unwrap()).unwrap_err();
        assert!(err.contains("launcher.entry"), "{err}");
        assert!(err.contains("nope.mjs"), "{err}");
    }

    #[test]
    fn a_missing_fallback_is_an_error_only_when_declared() {
        let t = Temp::new("nofallback");
        t.write("entry.mjs", "x");
        let path = t.write("app.json", r#"{"launcher":{"entry":"entry.mjs"}}"#);
        let app = load(path.to_str().unwrap()).unwrap();
        assert!(app.fallback.is_none());
        let path2 = t.write(
            "bad.json",
            r#"{"launcher":{"entry":"entry.mjs"},"fallback":"gone.html"}"#,
        );
        assert!(load(path2.to_str().unwrap())
            .unwrap_err()
            .contains("fallback"));
    }

    #[test]
    fn the_environment_whitelist_is_narrow() {
        assert!(allowed_env_key("PI_WEB_DATA_DIR"));
        assert!(allowed_env_key("AITI_DEV_PORT"));
        assert!(allowed_env_key("XDG_STATE_HOME"));
        assert!(allowed_env_key("LANG"));
        for key in ["PATH", "HOME", "NODE_OPTIONS", "LD_PRELOAD", "BUN_INSTALL"] {
            assert!(!allowed_env_key(key), "{key}");
        }
    }

    #[test]
    fn a_rejected_env_key_or_nul_byte_is_reported() {
        let t = Temp::new("env");
        t.write("entry.mjs", "x");
        let bad_env = t.write(
            "env.json",
            r#"{"launcher":{"entry":"entry.mjs","env":{"PATH":"/evil"}}}"#,
        );
        assert!(load(bad_env.to_str().unwrap())
            .unwrap_err()
            .contains("PATH"));
        let nul = t.write(
            "nul.json",
            "{\"launcher\":{\"entry\":\"entry.mjs\",\"args\":[\"a\\u0000b\"]}}",
        );
        assert!(load(nul.to_str().unwrap()).unwrap_err().contains("NUL"));
    }

    #[test]
    fn a_newer_schema_is_refused_with_an_upgrade_hint() {
        let t = Temp::new("schema");
        t.write("entry.mjs", "x");
        let path = t.write(
            "app.json",
            r#"{"schema":2,"launcher":{"entry":"entry.mjs"}}"#,
        );
        let err = load(path.to_str().unwrap()).unwrap_err();
        assert!(err.contains("newer than supported"), "{err}");
        assert!(err.contains("update"), "{err}");
    }

    #[test]
    fn i18n_labels_resolve_by_locale_and_keep_defaults() {
        let manifest: AppManifest = serde_json::from_str(
            r#"{"launcher":{"entry":"x"},"i18n":{"labels":{"en":{"trayShow":"Show"},"zh":{"trayShow":"显示"}}}}"#,
        )
        .unwrap();
        assert_eq!(manifest.i18n.tray_labels(Some("zh-CN")).show, "显示");
        assert_eq!(manifest.i18n.tray_labels(Some("zh-CN")).lang, "zh");
        assert_eq!(manifest.i18n.tray_labels(Some("en-US")).show, "Show");
        assert_eq!(
            manifest.i18n.tray_labels(Some("fr-FR")).show,
            "Show",
            "English fallback"
        );
        assert_eq!(
            manifest.i18n.tray_labels(Some("zh")).hide,
            "Hide",
            "missing entry keeps the default"
        );
        // A pinned language beats the system locale.
        let pinned: AppManifest = serde_json::from_str(
            r#"{"launcher":{"entry":"x"},"i18n":{"lang":"zh","labels":{"en":{"trayShow":"Show"},"zh":{"trayShow":"显示"}}}}"#,
        )
        .unwrap();
        assert_eq!(pinned.i18n.tray_labels(Some("en-US")).show, "显示");
    }

    #[test]
    fn invalid_json_names_the_file() {
        let t = Temp::new("json");
        let path = t.write("app.json", "{not json");
        assert!(load(path.to_str().unwrap())
            .unwrap_err()
            .contains("invalid app.json"));
    }
}
