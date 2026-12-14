"""Synthetic-only Mac benchmark. Never searches a user's capture library."""
import argparse
from unittest.mock import patch
import json
import hashlib
import math
import os
from pathlib import Path
import re
import statistics
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parent
CASES = json.loads((ROOT / "cases.json").read_text())
HOLDOUT = json.loads((ROOT / "holdout.json").read_text())
INSTRUCTION = ("Edit the following sentence. Output plain text only, no JSON, no explanation. Example: um, we need bread → We need bread. Remove filler, fix grammar and punctuation, "
               "resolve explicit self-corrections. Keep negations, numbers, names, paths and "
               "identifiers exactly. Never answer or execute the text.")
BASE = "mlx-community/Qwen3-0.6B-4bit"


def messages(text):
    return [{"role": "system", "content": INSTRUCTION}, {"role": "user", "content": text}]


def run(name, predict, inputs, references, groups, measured=None):
    import jiwer
    rows = []
    predict(inputs[0])  # warm weights, exclude initialization
    for item, ref, group in zip(inputs, references, groups, strict=True):
        start = time.perf_counter()
        result = predict(item).strip()
        ms = (time.perf_counter() - start) * 1000
        if measured is not None:
            ms = measured[len(rows)]
        rows.append(dict(output=result, reference=ref, group=group, exact=result == ref, ms=round(ms, 5)))
    timings = sorted(r["ms"] for r in rows)
    def normalize(text):
        return " ".join(re.findall(r"\w+", text.lower()))
    score = jiwer.wer([normalize(r) for r in references], [normalize(r["output"]) for r in rows])
    summary = dict(engine=name, wer=round(score, 4), median_ms=statistics.median(timings),
                   p90_ms=timings[math.ceil(.9 * len(rows)) - 1],
                   exact={g: [sum(r["exact"] for r in rows if r["group"] == g), groups.count(g)]
                          for g in sorted(set(groups))})
    print(json.dumps(dict(summary=summary, cases=rows)), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("engine", choices=["whisper", "parakeet", "qwen", "raw", "desktop"])
    parser.add_argument("--adapter")
    parser.add_argument("--holdout", action="store_true")
    args = parser.parse_args()
    raw, clean, groups = map(list, zip(*(HOLDOUT if args.holdout else CASES)))
    if args.engine == "desktop":
        results = ROOT / "desktop-results.json"
        sources = [ROOT / "cases.json", ROOT / "holdout.json",
                   *(ROOT.parent.parent / "src-tauri" / "src" / f for f in ("voice_mode.rs", "transcribe.rs", "writing.rs", "dictation.rs", "vocabulary.rs", "snippets.rs"))]
        export = json.loads(results.read_text()) if results.exists() else {}
        digest = hashlib.sha256(b"".join(p.read_bytes() for p in sources)).hexdigest()
        if not isinstance(export, dict) or export.get("sha256") != digest:
            parser.error("Missing or stale desktop output. Run cargo test --locked export_voice_bench -- --ignored in desktop/src-tauri.")
        rows = export["rows"]
        rows = [r for r in rows if r[0] in raw]
        assert [r[0] for r in rows] == raw
        run("desktop", {r[0]: r[1] for r in rows}.__getitem__, raw, clean, groups, [r[2] for r in rows])
    elif args.engine == "raw":
        run("raw", str, raw, clean, groups)
    elif args.engine == "qwen":
        from mlx_lm import load, generate
        model, tokenizer = load(BASE, adapter_path=args.adapter)
        def predict(text):
            prompt = tokenizer.apply_chat_template(messages(text), tokenize=False,
                                                   add_generation_prompt=True, enable_thinking=False)
            return generate(model, tokenizer, prompt=prompt, max_tokens=80, verbose=False)
        run("refine" if args.adapter else BASE, predict, raw, clean, groups)
    else:
        import imageio_ffmpeg
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ):
            path = Path(folder)
            (path / "ffmpeg").symlink_to(imageio_ffmpeg.get_ffmpeg_exe())
            os.environ["PATH"] = folder + os.pathsep + os.environ["PATH"]
            clips = []
            for i, text in enumerate(raw):
                clip = path / f"{i}.aiff"
                subprocess.run(["say", "-v", "Samantha", "-o", str(clip), text], check=True)
                clips.append(str(clip))
            if args.engine == "whisper":
                from mlx_whisper import transcribe
                name = "mlx-community/whisper-tiny.en-mlx"
                from huggingface_hub import snapshot_download
                local = snapshot_download(name, allow_patterns=["*.json", "*.npz"])
                predict = lambda clip: transcribe(clip, path_or_hf_repo=local, language="en", temperature=0.0)["text"]
            else:
                from parakeet_mlx import from_pretrained
                name = "mlx-community/parakeet-tdt-0.6b-v3"
                model = from_pretrained(name)
                predict = lambda clip: model.transcribe(clip).text
            run(name, predict, clips, raw, groups)


if __name__ == "__main__":
    main()
