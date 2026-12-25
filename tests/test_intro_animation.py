"""Ensure the Windows app has no startup animation or replay code."""
from pathlib import Path
import re
import unittest

HTML = (Path(__file__).resolve().parents[1] / "web" / "index.html").read_text(encoding="utf-8")
MARKUP = HTML.split("<body>", 1)[1].split("<script>", 1)[0]


class DirectStartupTests(unittest.TestCase):
    def test_no_launch_animation_assets_or_controls(self):
        self.assertNotRegex(HTML, re.compile(
            r"wrldIntro|wrld-intro|introVeil|introParticleCanvas|introLogo|introLettering|"
            r"intro-(?:veil|particles|logo|lettering|letter|final-reveal)|replayIntro|"
            r"MAGICULE_COUNT|MAGICULE_PER_LETTER|SINGULARITY|singularity-settings|"
            r"magiculeOverlaySafetyHide|wrldHeaderBloom|launch animation|Magicule Singularity",
            re.IGNORECASE))

    def test_wordmark_and_first_run_remain(self):
        header = MARKUP.split('<div class="brand">', 1)[1].split('<label class="search"', 1)[0]
        for letter in "WRLD":
            self.assertIn('class="header-letter">' + letter + "</span>", header)
        self.assertIn('id="setupLogin"', MARKUP)
        self.assertIn('id="setupSources"', MARKUP)
        self.assertIn('id="starfield"', MARKUP)
        self.assertNotIn('id="visualizer"', MARKUP)
        self.assertEqual(HTML.count("<script>"), 1)
        self.assertEqual(HTML.count("</script>"), 1)


if __name__ == "__main__":
    unittest.main()
