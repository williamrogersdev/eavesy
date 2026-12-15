import json
import unittest

from native.render import HERE, score


class RenderTests(unittest.TestCase):
    def test_frozen_runs(self):
        refs = json.loads((HERE.parent / "holdout.json").read_text())
        runs = json.loads((HERE / "render.json").read_text())
        for name, fast, both, timings in (
            ("shared_folder", 0, 0, (1140.6, 1185.3, 1247.4)),
            ("direct", 24, 12, (92.5, 117.9, 141.5)),
        ):
            result = score(runs[name], refs)
            self.assertEqual(result, dict(
                trials=24, under_500=fast, exact=12, both=both,
                median_ms=timings[0], p90_ms=timings[1], max_ms=timings[2],
            ))

    def test_boundary_and_correctness_are_independent(self):
        row = dict(id=0, heard="Five.", text="5.", hold_ms=5000, finish_ms=55, render_ms=499)
        refs = [("five", "Five.", "number"), ("six", "Six.", "number")]
        result = score([dict(row, id=1, text="Six.", render_ms=500), row], refs)
        self.assertEqual((result["exact"], result["under_500"], result["both"]), (1, 1, 0))
        self.assertEqual(result["median_ms"], 499.5)
        with self.assertRaises(ValueError):
            score([row], refs)
        for change in [dict(id=0), dict(id=-1), dict(render_ms=float("nan")),
                       dict(hold_ms=5001), dict(text=" "), dict(finish_ms=False)]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                score([row, {**row, "id": 1, **change}], refs)
