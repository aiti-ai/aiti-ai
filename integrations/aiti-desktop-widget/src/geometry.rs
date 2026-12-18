//! Opt-in geometry persistence for `--persist-geometry`.
//!
//! The shell stays stateless by default: nothing is read or written unless the flag
//! is on. State is a JSON map keyed by window title, so several shells can share one
//! state file. Writes are debounced on a writer thread; the final state is also
//! written synchronously when the window is asked to close.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// A saved window geometry in logical screen coordinates (same units as the
/// `moved`/`resized` events, so restore and save stay symmetric across DPI scales).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Geometry {
    pub width: f64,
    pub height: f64,
    pub x: f64,
    pub y: f64,
}

impl Default for Geometry {
    fn default() -> Self {
        Self {
            width: 0.0,
            height: 0.0,
            x: 0.0,
            y: 0.0,
        }
    }
}

impl Geometry {
    fn center(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }

    /// A geometry is restorable only if it is sane and its center still lands on one
    /// of the current monitors (in logical coordinates). A monitor that was unplugged
    /// or a resolution change can invalidate it; the caller then falls back to center.
    pub fn restorable_on(&self, displays: &[crate::display::DisplayInfo]) -> bool {
        if !(self.width > 1.0 && self.height > 1.0) {
            return false;
        }
        if !self.x.is_finite() || !self.y.is_finite() {
            return false;
        }
        let (cx, cy) = self.center();
        crate::display::display_at(displays, cx, cy).is_some()
    }
}

/// Load the full state map. Any error (missing file, corrupt JSON, wrong shape)
/// yields an empty map — persistence must never block a launch.
pub fn load_map(path: &Path) -> Value {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(_) => return Value::Object(serde_json::Map::new()),
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => Value::Object(map),
        _ => Value::Object(serde_json::Map::new()),
    }
}

/// Read one entry. `None` = no entry or corrupt entry.
pub fn load_entry(path: &Path, title: &str) -> Option<Geometry> {
    let map = load_map(path);
    let value = map.get(title)?;
    let geometry: Geometry = serde_json::from_value(value.clone()).ok()?;
    Some(geometry)
}

/// Atomically upsert one entry: read map, insert, write temp file, rename over.
pub fn save_entry(path: &Path, title: &str, geometry: &Geometry) -> std::io::Result<()> {
    let mut map = load_map(path);
    let Value::Object(ref mut slots) = map else {
        unreachable!()
    };
    slots.insert(
        title.to_string(),
        json!({ "width": geometry.width, "height": geometry.height, "x": geometry.x, "y": geometry.y }),
    );
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    {
        let text = serde_json::to_string_pretty(&map).unwrap_or_else(|_| "{}".to_string());
        std::fs::write(&tmp, text)?;
    }
    std::fs::rename(&tmp, path)
}

/// Debounced writer: coalesces rapid `moved`/`resized` bursts into one disk write
/// after `QUIET` of silence. Event-driven (channel receive), never polled.
pub struct GeometryWriter {
    tx: mpsc::Sender<(String, Geometry)>,
}

const QUIET: Duration = Duration::from_millis(300);

impl GeometryWriter {
    pub fn spawn(path: PathBuf) -> Self {
        let (tx, rx) = mpsc::channel::<(String, Geometry)>();
        std::thread::Builder::new()
            .name("geometry-writer".to_string())
            .spawn(move || {
                let mut pending: Option<(String, Geometry)> = None;
                loop {
                    let (mut title, mut geometry) = match pending.take() {
                        Some(entry) => entry,
                        None => match rx.recv() {
                            Ok(entry) => entry,
                            Err(_) => return,
                        },
                    };
                    // Keep extending the quiet window while updates keep arriving,
                    // then flush once and go back to blocking receive.
                    loop {
                        match rx.recv_timeout(QUIET) {
                            Ok((next_title, next_geometry)) => {
                                title = next_title;
                                geometry = next_geometry;
                            }
                            Err(RecvTimeoutError::Timeout) => {
                                let _ = save_entry(&path, &title, &geometry);
                                break;
                            }
                            Err(RecvTimeoutError::Disconnected) => {
                                let _ = save_entry(&path, &title, &geometry);
                                return;
                            }
                        }
                    }
                }
            })
            .expect("spawn geometry writer");
        Self { tx }
    }

    pub fn update(&self, title: &str, geometry: Geometry) {
        let _ = self.tx.send((title.to_string(), geometry));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::display::DisplayInfo;
    use std::time::Instant;

    fn display(
        index: usize,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        scale: f64,
        primary: bool,
    ) -> DisplayInfo {
        DisplayInfo {
            index,
            name: Some(format!("MON-{index}")),
            physical_x: x,
            physical_y: y,
            physical_width: w,
            physical_height: h,
            scale,
            primary,
        }
    }

    fn geometry(width: f64, height: f64, x: f64, y: f64) -> Geometry {
        Geometry {
            width,
            height,
            x,
            y,
        }
    }

    #[test]
    fn entry_round_trips_through_the_state_file() {
        let dir =
            std::env::temp_dir().join(format!("aiti-widget-geometry-test-{}", std::process::id()));
        let path = dir.join("geometry.json");
        std::fs::create_dir_all(&dir).unwrap();
        assert!(load_entry(&path, "pi-web").is_none());
        save_entry(&path, "pi-web", &geometry(1280.0, 800.0, 90.0, 60.0)).unwrap();
        save_entry(&path, "other", &geometry(900.0, 140.0, 10.0, 10.0)).unwrap();
        let restored = load_entry(&path, "pi-web").unwrap();
        assert_eq!(restored.width, 1280.0);
        assert_eq!(restored.height, 800.0);
        assert_eq!(restored.x, 90.0);
        assert_eq!(restored.y, 60.0);
        assert_eq!(load_entry(&path, "missing"), None);
        // Corrupt file degrades to an empty map, not an error.
        std::fs::write(&path, "not json").unwrap();
        assert!(load_entry(&path, "pi-web").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restorable_requires_sane_size_and_a_current_monitor() {
        let displays = vec![
            display(0, 0, 0, 1920, 1080, 1.0, true),
            display(1, 1920, 0, 2560, 1440, 1.0, false),
        ];
        // Center inside monitor 1 (logical).
        assert!(geometry(900.0, 600.0, 2000.0, 100.0).restorable_on(&displays));
        // Center outside every monitor.
        assert!(!geometry(900.0, 600.0, 5000.0, 100.0).restorable_on(&displays));
        // Degenerate size.
        assert!(!geometry(0.0, 600.0, 10.0, 10.0).restorable_on(&displays));
        assert!(!geometry(900.0, 0.0, 10.0, 10.0).restorable_on(&displays));
        // Non-finite coordinates.
        assert!(!geometry(900.0, 600.0, f64::NAN, 10.0).restorable_on(&displays));
        // Scale-aware: a 2x monitor starting at physical 3840 starts at logical 1920.
        let retina = vec![display(0, 3840, 0, 3840, 2160, 2.0, true)];
        assert!(geometry(900.0, 600.0, 2000.0, 100.0).restorable_on(&retina));
        assert!(!geometry(900.0, 600.0, 100.0, 100.0).restorable_on(&retina));
        // No monitors at all -> never restorable.
        assert!(!geometry(900.0, 600.0, 10.0, 10.0).restorable_on(&[]));
    }

    #[test]
    fn writer_flushes_the_last_geometry_after_the_quiet_window() {
        let dir = std::env::temp_dir().join(format!(
            "aiti-widget-geometry-writer-{}",
            std::process::id()
        ));
        let path = dir.join("geometry.json");
        std::fs::create_dir_all(&dir).unwrap();
        let writer = GeometryWriter::spawn(path.clone());
        writer.update("pi-web", geometry(100.0, 100.0, 0.0, 0.0));
        writer.update("pi-web", geometry(1280.0, 800.0, 90.0, 60.0));
        // The first update may already have been flushed between the two sends; the
        // final state must always converge to the last one after the quiet window.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(entry) = load_entry(&path, "pi-web") {
                if entry.width == 1280.0 && entry.x == 90.0 {
                    break;
                }
                if Instant::now() > deadline {
                    panic!("writer never converged: {entry:?}");
                }
            } else if Instant::now() > deadline {
                panic!("writer wrote nothing");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        drop(writer);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
