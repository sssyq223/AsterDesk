#!/usr/bin/env python3
"""Render the Windows unread-count sprite; Electron nativeImage cannot decode SVG.

Run on Windows with Pillow: python scripts/make-taskbar-badges.py
Only rasterized glyphs are shipped, not the system font.
"""

from pathlib import Path
import os

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
CELL = 32
SCALE = 4


def main() -> None:
    font_path = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts/segoeuib.ttf"
    sheet = Image.new("RGBA", (100 * CELL, CELL))
    for index in range(100):
        label = str(index + 1) if index < 99 else "99+"
        image = Image.new("RGBA", (CELL * SCALE, CELL * SCALE))
        draw = ImageDraw.Draw(image)
        draw.ellipse((SCALE, SCALE, 31 * SCALE, 31 * SCALE),
                     fill="#f2f2f2", outline="#c5c5c5", width=SCALE)
        font_size = {1: 22, 2: 19, 3: 14}[len(label)]
        font = ImageFont.truetype(str(font_path), font_size * SCALE)
        bounds = draw.textbbox((0, 0), label, font=font)
        x = (CELL * SCALE - bounds[2] - bounds[0]) / 2
        y = (CELL * SCALE - bounds[3] - bounds[1]) / 2
        draw.text((x, y), label, font=font, fill="#111111")
        sheet.paste(image.resize((CELL, CELL), Image.Resampling.LANCZOS), (index * CELL, 0))
    target = ROOT / "apps/desktop/build/taskbar-badges.png"
    sheet.save(target, optimize=True)
    print(f"wrote {target}")


if __name__ == "__main__":
    main()
