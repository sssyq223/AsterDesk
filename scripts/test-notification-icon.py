"""Verify generated notification artwork without changing other platform icons."""

import importlib.util
import sys
import unittest
from pathlib import Path

from PIL import Image, ImageChops

SCRIPT = Path(__file__).with_name("make-notification-icon.py")
SPEC = importlib.util.spec_from_file_location("notification_icon", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
sys.dont_write_bytecode = True
SPEC.loader.exec_module(MODULE)


class NotificationIconTests(unittest.TestCase):
    def test_generated_resource_matches_logo_and_fills_the_header(self):
        with Image.open(MODULE.BUILD / "icon_1024.png") as source:
            expected = MODULE.notification_icon(source)
        with Image.open(MODULE.BUILD / "notification-icon.png") as generated:
            self.assertEqual(generated.size, (256, 256))
            self.assertIsNone(ImageChops.difference(expected, generated).getbbox())
            bounds = generated.getchannel("A").point(lambda value: 255 if value >= 128 else 0).getbbox()
            self.assertGreaterEqual(max(bounds[2] - bounds[0], bounds[3] - bounds[1]), 232)
            self.assertGreaterEqual(min(bounds), 4)
            self.assertLessEqual(max(bounds), 252)

    def test_empty_artwork_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "visible pixels"):
            MODULE.notification_icon(Image.new("RGBA", (1024, 1024)))


if __name__ == "__main__":
    unittest.main()
