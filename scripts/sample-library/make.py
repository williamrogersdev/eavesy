#!/usr/bin/env python3
"""Turn the scripts in recordings/ into WAV files with the macOS `say` command.

Each line of a script is `Speaker: what they say`. Every speaker gets a
different voice, so the result sounds like a short conversation and can be
imported at https://eavesy.com/app/import to fill a demo or test account.

    python3 scripts/sample-library/make.py [output directory]

The default output directory is scripts/sample-library/out (not committed).
macOS only. A voice that is missing can be added under System Settings →
Accessibility → Spoken Content → System Voice → Manage Voices.
"""
import pathlib
import shutil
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
HERE = pathlib.Path(__file__).parent


def read_script(script):
    """The (speaker, text) lines of one script, or exit naming the bad line."""
    lines = []
    for n, line in enumerate(script.read_text().splitlines(), 1):
        if not line.strip():
            continue
        speaker, colon, text = line.partition(":")
        speaker, text = speaker.strip(), text.strip()
        if not colon or not text:
            sys.exit(f"{script.name}:{n}: expected `Speaker: text`")
        if speaker not in VOICES:
            sys.exit(f"{script.name}:{n}: no voice for speaker {speaker!r}; add one to VOICES")
        lines.append((speaker, text))
    return lines


def check_voices():
    if not shutil.which("say"):
        sys.exit("This needs the macOS `say` command.")
    listed = subprocess.run(["say", "-v", "?"], check=True, capture_output=True, text=True).stdout
    installed = {line.split("  ")[0].split(" (")[0].strip() for line in listed.splitlines()}
    missing = sorted(set(VOICES.values()) - installed)
    if missing:
        sys.exit(f"Missing voices: {', '.join(missing)}. Add them under System Settings, or change VOICES.")


def speak(script, lines):
    frames = []
    with tempfile.TemporaryDirectory() as tmp:
        for n, (speaker, text) in enumerate(lines):
            part = pathlib.Path(tmp) / f"{n}.wav"
            voice = VOICES[speaker]
            done = subprocess.run(["say", "-v", voice, f"--data-format=LEI16@{RATE}", "-o", str(part), text])
            if done.returncode:
                sys.exit(f"{script.name}: `say` failed for {speaker} (voice {voice})")
            with wave.open(str(part), "rb") as w:
                if (w.getnchannels(), w.getsampwidth(), w.getframerate()) != (1, 2, RATE):
                    sys.exit(f"{script.name}: `say` wrote an unexpected audio format for voice {voice}")
                frames.append(w.readframes(w.getnframes()))
    return PAUSE.join(frames)


def main():
    out = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "out"
    scripts = [(s, read_script(s)) for s in sorted((HERE / "recordings").glob("*.txt"))]
    check_voices()
    out.mkdir(parents=True, exist_ok=True)
    for script, lines in scripts:
        data = speak(script, lines)
        target = out / f"{script.stem}.wav"
        with wave.open(str(target), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes(data)
        print(f"{target}  {len(data) / 2 / RATE:.0f} s")


if __name__ == "__main__":
    main()
