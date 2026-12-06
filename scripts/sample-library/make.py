#!/usr/bin/env python3
"""Turn the scripts in recordings/ into WAV files with the macOS `say` command.

Each line of a script is `Speaker: what they say`. Every speaker gets a
different voice, so the result sounds like a short meeting and can be imported
at https://eavesy.com/app/import to fill a demo or test account.

    python3 scripts/sample-library/make.py [output directory]

The default output directory is scripts/sample-library/out (not committed).
"""
import pathlib
import subprocess
import sys
import tempfile
import wave

RATE = 16000
VOICES = {
    "Maya": "Samantha",
    "Tom": "Daniel",
    "Priya": "Karen",
    "Arjun": "Rishi",
    "Daniel": "Moira",
}
PAUSE = b"\x00\x00" * int(RATE * 0.45)

here = pathlib.Path(__file__).parent
out = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else here / "out"
out.mkdir(parents=True, exist_ok=True)

for script in sorted((here / "recordings").glob("*.txt")):
    frames = []
    with tempfile.TemporaryDirectory() as tmp:
        for n, line in enumerate(script.read_text().splitlines()):
            if not line.strip():
                continue
            speaker, text = line.split(":", 1)
            part = pathlib.Path(tmp) / f"{n}.wav"
            subprocess.run(
                ["say", "-v", VOICES[speaker.strip()], f"--data-format=LEI16@{RATE}", "-o", str(part), text.strip()],
                check=True,
            )
            with wave.open(str(part), "rb") as w:
                frames.append(w.readframes(w.getnframes()))
    target = out / f"{script.stem}.wav"
    with wave.open(str(target), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(PAUSE.join(frames))
    seconds = sum(len(f) for f in frames) / 2 / RATE
    print(f"{target}  {seconds:.0f} s")
