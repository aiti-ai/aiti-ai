#!/usr/bin/env python3
"""Generate integrations/pi-web-desktop/assets/dmg-background.png — the mac dmg
drag-to-install backdrop.

Canvas is 1316x782 px tagged 144 dpi so Finder draws it at 658x391 pt (the
dmg window size macos.mjs derives from the png). Layout rules (measured on
Big Sur, see packaging/targets/macos.mjs):

- Finder places each icon glyph center at its Iloc content-coordinate; with
  icon_size 96 the app/Applications glyphs sit at (167,161)/(467,161) pt =
  (334,322)/(934,322) px — the dashed drop rings are drawn there.
- Finder renders item labels in the system text color (near-black on light
  mode), so the canvas stays light for label contrast.
- The bottom hint lines keep >=16 pt clearance to the window edge (the old
  dark art ran its text into the bottom edge and got clipped).

Usage: python3 dmg-background-gen.py > ../assets/dmg-background.png
(or pass an output path). Needs Pillow + the Noto Sans CJK ttc fonts.
"""
import os, sys
from PIL import Image, ImageDraw, ImageFont

W, H = 1316, 782                      # = 658x391 pt at 2x
DPI = (144, 144)
FONT_DIR = "/usr/share/fonts/opentype/noto"
SC = 2                                # NotoSansCJK-*.ttc face index of "SC"

def font(weight, size_pt):
    return ImageFont.truetype(
        os.path.join(FONT_DIR, f"NotoSansCJK-{weight}.ttc"), size_pt * 2, index=SC)

INK = (22, 32, 58)          # headline
SUB = (91, 101, 121)        # tagline
MUTED = (138, 147, 173)     # meta / hint line 2
HINT = (60, 69, 96)         # hint line 1
RING = (185, 193, 218)      # dashed drop rings
LOGO = os.path.join(os.path.dirname(__file__), "..", "assets", "icon-512.png")

img = Image.new("RGB", (W, H))
d = ImageDraw.Draw(img)
overlay = Image.new("RGBA", (W, H))
dov = ImageDraw.Draw(overlay)

# --- canvas: quiet vertical light gradient ------------------------------- */
top, bottom = (250, 251, 253), (233, 237, 246)
for y in range(H):
    t = y / (H - 1)
    d.line([(0, y), (W, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(top, bottom)))

# --- brand head (top-left): logo + full product name + tagline ------------ */
logo_src = Image.open(os.path.abspath(LOGO)).convert("RGBA").resize((96, 96), Image.LANCZOS)
logo_mask = Image.new("L", (96, 96), 0)
ImageDraw.Draw(logo_mask).rounded_rectangle([0, 0, 95, 95], radius=22, fill=255)
logo = Image.new("RGBA", (96, 96), (0, 0, 0, 0))
logo.paste(logo_src, (0, 0), logo_mask)
img.paste(logo, (96, 64), logo)
tx = 96 + 96 + 36
d.text((tx, 70), "pi-web-desktop", font=font("Bold", 23), fill=INK)
d.text((tx, 128), "实例管理 · 托盘常驻 · Instance management · Tray resident", font=font("Medium", 13), fill=SUB)

# --- dashed drop rings at the icon target centers ------------------------ */
def ring(cx, cy, r):
    dov.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(99, 112, 200, 10))
    step = 12                                    # degrees of arc per dash
    gap = 7
    a = 0
    while a < 360:
        dov.arc([cx - r, cy - r, cx + r, cy + r], a, a + step, fill=(166, 176, 207, 255), width=3)
        a += step + gap

ring(334, 322, 140)                              # app target (167,161) pt
ring(934, 322, 140)                              # Applications target (467,161) pt

# subtle drag arrow between the two rings
ay = 322
for x in range(508, 742, 26):
    dov.line([(x, ay), (x + 14, ay)], fill=(197, 204, 223, 255), width=3)
dov.polygon([(756, ay - 11), (756, ay + 11), (778, ay)], fill=(197, 204, 223, 255))

img = Image.alpha_composite(img.convert("RGBA"), overlay).convert("RGB")
d = ImageDraw.Draw(img)

# --- bottom hints, with real clearance to the window edge ---------------- */
def centered(text, f, y, fill):
    w = d.textlength(text, font=f)
    d.text(((W - w) / 2, y), text, font=f, fill=fill)

centered("拖到 Applications 完成安装 · Drag onto Applications to install",
         font("Medium", 15), 645, HINT)
centered("首次打开：右键 → 打开 · First open: right-click → Open · aiti.pw · @aiti-ai/pi-web",
         font("Regular", 12), 691, MUTED)

out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(__file__), "..", "assets", "dmg-background.png")
img.save(out, dpi=DPI)
print("wrote", os.path.abspath(out), img.size, "dpi", DPI)
