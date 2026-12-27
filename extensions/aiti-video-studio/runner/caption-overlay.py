#!/usr/bin/env python3
"""Minimal always-on-top transparent desktop caption window (GTK3/X11 fallback).

The host component is intentionally dependency-light (GTK3 + Python GI).
still the preferred production overlay; this fallback is testable on Xvfb/VNC now.
Reads JSONL from stdin: {"text": "..."} (empty text clears).
"""
import argparse
import json
import sys
import threading

import gi
gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--x", type=int, default=0)
    ap.add_argument("--y", type=int, default=0)
    ap.add_argument("--width", type=int, default=800)
    ap.add_argument("--height", type=int, default=110)
    args = ap.parse_args()

    win = Gtk.Window(type=Gtk.WindowType.TOPLEVEL)
    win.set_title("aiti-video-caption")
    win.set_decorated(False)
    win.set_keep_above(True)
    win.set_skip_taskbar_hint(True)
    win.set_accept_focus(False)
    win.set_resizable(False)
    win.set_default_size(args.width, args.height)
    win.move(args.x, args.y)
    win.set_app_paintable(True)
    screen = win.get_screen()
    visual = screen.get_rgba_visual()
    if visual is not None:
        win.set_visual(visual)

    provider = Gtk.CssProvider()
    provider.load_from_data(b"""
      window { background-color: transparent; }
      #caption { background-color: rgba(10,12,18,0.90); color: #ffffff;
                 border: 1px solid rgba(255,255,255,0.16); border-radius: 14px;
                 padding: 14px 24px; font-size: 24px; font-weight: 500;
                 font-family: 'Noto Sans CJK SC', 'Noto Sans', sans-serif; }
    """)
    Gtk.StyleContext.add_provider_for_screen(screen, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

    box = Gtk.Box()
    box.set_halign(Gtk.Align.CENTER)
    box.set_valign(Gtk.Align.END)
    label = Gtk.Label()
    label.set_name("caption")
    label.set_line_wrap(True)
    label.set_max_width_chars(70)
    label.set_justify(Gtk.Justification.CENTER)
    box.add(label)
    win.add(box)
    win.show_all()

    def update(text: str) -> bool:
        label.set_text(text or "")
        return False

    def read_stdin() -> None:
        for line in sys.stdin:
            try:
                obj = json.loads(line)
            except Exception:
                continue
            GLib.idle_add(update, str(obj.get("text") or ""))

    threading.Thread(target=read_stdin, daemon=True).start()
    Gtk.main()
    return 0


if __name__ == "__main__":
    sys.exit(main())
