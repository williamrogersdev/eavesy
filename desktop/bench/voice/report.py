"""Replay local/model results, rejecting mismatched references."""
from pathlib import Path
import json
from guard import guarded

out = Path(__file__).resolve().parent / "out"
for fixture, model, local in [("cases", "refine-v2", "desktop"), ("holdout", "refine-test", "desktop-test")]:
    raw = json.loads((out.parent / (fixture + ".json")).read_text())
    prediction, baseline = [json.loads((out / (key + ".json")).read_text())["cases"] for key in (model, local)]
    results = []
    for (text, target, group), pred, base in zip(raw, prediction, baseline, strict=True):
        assert pred["reference"] == base["reference"] == target
        assert pred["group"] == base["group"] == group
        result = guarded(text, pred["output"], base["output"])
        results.append((result == target, text, result))
    (out / (fixture + "-guarded.json")).write_text(json.dumps(results, indent=2) + "\n")
    print(fixture, sum(r[0] for r in results), "/", len(results))
    for ok, text, result in results:
        if not ok:
            print("  review", text, "->", result)
