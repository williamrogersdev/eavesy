"""Measure finish() on real-time synthetic audio with the installed English model."""
import json
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import tempfile

import imageio_ffmpeg

HERE = Path(__file__).resolve().parent
AUDIO = HERE.parents[2] / "swift-audio"


def run():
    inputs = json.loads((HERE.parent / "holdout.json").read_text())
    # A separate package keeps test access to the private initializer and
    # generated files out of the app. Never use or replace real recordings.
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        for file in ["Package.swift", "SwiftAudio-Info.plist"]:
            shutil.copy(AUDIO / file, work)
        shutil.copytree(AUDIO / "Sources", work / "Sources")
        tests = work / "Tests/SwiftAudioTests"
        tests.mkdir(parents=True)
        shutil.copy(HERE / "SyntheticSpeechTests.swift", tests)
        with (work / "Sources/SwiftAudio/CaptionEngines.swift").open("a") as dst:
            dst.write("\n" + (HERE / "Factory.swift").read_text())
        clips = work / "Clips"
        clips.mkdir()
        for i, (script, _, _) in enumerate(inputs):
            source = clips / f"{i}.aiff"
            subprocess.run(["say", "-v", "Samantha", "-o", source, script], check=True)
            subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-loglevel", "error",
                            "-threads", "1", "-i", source, "-ar", "48000", "-ac", "1",
                            "-c:a", "pcm_f32le", clips / f"{i}.wav"], check=True)
        env = os.environ.copy()
        env.setdefault("DEVELOPER_DIR", "/Applications/Xcode.app/Contents/Developer")
        subprocess.run(["swift", "test", "-j", "2", "--filter", "SyntheticSpeechTests"],
                       cwd=work, env=env, check=True)
        rows = [json.loads((clips / f"{i}.json").read_text()) for i in range(len(inputs))]
    times = sorted(row["finish_ms"] for row in rows)
    print(f"{len(times)} clips, median {statistics.median(times):.1f} ms, "
          f"p90 {times[(9 * len(times) - 1) // 10]:.1f} ms, max {max(times):.1f} ms")
    output = HERE.parent / "out/native.json"
    output.parent.mkdir(exist_ok=True)
    output.write_text(json.dumps(rows, indent=2) + "\n")


if __name__ == "__main__":
    run()
