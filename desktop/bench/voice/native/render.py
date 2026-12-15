"""Score the frozen split-Mac Clean trials without running either Mac."""
import json
import math
from pathlib import Path
import statistics

HERE = Path(__file__).resolve().parent


def score(rows, references):
    if len(rows) != len(references) or not references:
        raise ValueError("Expected one trial per reference")
    ids = set()
    times = []
    exact = fast = both = 0
    for row in rows:
        i = row["id"]
        if type(i) is not int or not 0 <= i < len(references) or i in ids:
            raise ValueError(f"Invalid or duplicate trial ID {i}")
        ids.add(i)
        for name in ("heard", "text"):
            if not isinstance(row[name], str) or not row[name].strip():
                raise ValueError(f"Missing {name} for clip {i}")
        for name in ("hold_ms", "finish_ms", "render_ms"):
            value = row[name]
            if type(value) not in (float, int) or not math.isfinite(value) or value <= 0:
                raise ValueError(f"Invalid {name} for clip {i}")
        if row["hold_ms"] > 5000:
            raise ValueError(f"Hold over five seconds for clip {i}")
        times.append(row["render_ms"])
        match = row["text"] == references[i][1]
        under = row["render_ms"] < 500
        exact += match
        fast += under
        both += match and under
    times.sort()
    return {
        "trials": len(times), "under_500": fast, "exact": exact, "both": both,
        "median_ms": round(statistics.median(times), 1),
        "p90_ms": round(times[math.ceil(0.9 * len(times)) - 1], 1),
        "max_ms": round(times[-1], 1),
    }


if __name__ == "__main__":
    references = json.loads((HERE.parent / "holdout.json").read_text())
    runs = json.loads((HERE / "render.json").read_text())
    for name in ("shared_folder", "direct"):
        print(name, json.dumps(score(runs[name], references)))
