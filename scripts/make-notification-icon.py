#!/usr/bin/env python3
"""Generate the tightly framed Windows notification header PNG from the logo."""

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "apps" / "desktop" / "build"


def notification_icon(source: Image.Image) -> Image.Image:
    source = source.convert("RGBA")
    # Ignore near-transparent antialiasing when framing the visible artwork.
    bounds = source.getchannel("A").point(lambda value: 255 if value >= 16 else 0).getbbox()
    if bounds is None:
        raise ValueError("notification logo must contain visible pixels")
    mark = source.crop(bounds)
    mark.thumbnail((240, 240), Image.Resampling.LANCZOS)
    result = Image.new("RGBA", (256, 256))
    result.paste(mark, ((256 - mark.width) // 2, (256 - mark.height) // 2))
    return result


if __name__ == "__main__":
    with Image.open(BUILD / "icon_1024.png") as source:
        notification_icon(source).save(BUILD / "notification-icon.png")
    print("wrote apps/desktop/build/notification-icon.png")
