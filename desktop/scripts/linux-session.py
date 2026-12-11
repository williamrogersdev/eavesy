#!/usr/bin/env python3
"""Drives the real Linux app in a GNOME desktop nobody sees.

The session is a headless GNOME Shell with its own D-Bus, home folder, clipboard
and PipeWire. Its only microphone and speaker are made up, and it refuses to
start if a real one is in sight. Nothing here touches your own desktop.

  up                     start the desktop (leave it running)
  run [PROGRAM] [A=B…]   (re)start Eavesy in it: the debug build, or PROGRAM
  shot FILE.png          take a picture of its screen (1600x1000)
  click X Y | move X Y   use its mouse
  key ctrl+shift+e       press keys; digits too: alt+shift+4
  type TEXT
  play FILE.wav          say something into its microphone
  wins                   list its windows: title, x, y, width, height, on top, has the keyboard
  exec COMMAND…          run something in it
  logs                   what Eavesy printed
  down                   stop everything and delete its home

Needs gnome-shell, pipewire, wireplumber, pipewire-pulse and dbus-run-session,
which Ubuntu's desktop already has.
"""
import json, os, pathlib, shutil, signal, subprocess, sys, time

DESKTOP = pathlib.Path(__file__).resolve().parent.parent
STATE = DESKTOP / "src-tauri/target/linux-session"
# Sockets need a short path, the app's own in its home among them.
RUNTIME = pathlib.Path(os.environ.get("XDG_RUNTIME_DIR", "/tmp")) / "eavesy-session"
HOME = pathlib.Path.home() / ".cache/eavesy-session"
APP = DESKTOP / "src-tauri/target/debug/eavesy"
ENV, SHELL_LOG, APP_LOG = STATE / "env.json", STATE / "shell.log", STATE / "app.log"
DISPLAY_NAME = "eavesy-test"

INSIDE = r"""
set -u
pipewire >/dev/null 2>&1 & wireplumber >"$STATE/wireplumber.log" 2>&1 & pipewire-pulse >/dev/null 2>&1 &
for _ in $(seq 50); do [ -S "$XDG_RUNTIME_DIR/pulse/native" ] && break; sleep .1; done; sleep 1
pw-cli create-node adapter '{ factory.name=support.null-audio-sink node.name=fake-speakers media.class=Audio/Sink object.linger=true audio.position=[FL FR] }' >/dev/null
pw-loopback --capture-props='media.class=Audio/Sink node.name=mic-in' --playback-props='media.class=Audio/Source node.name=fake-mic' >/dev/null 2>&1 &
sleep 1
wpctl set-default "$(pw-dump | python3 -c 'import json,sys; print(next(o["id"] for o in json.load(sys.stdin) if (o.get("info") or {}).get("props",{}).get("node.name")=="fake-mic"))')"
sleep 2
if pw-dump | grep -qE '"(alsa|api\.alsa|api\.bluez5)\.[a-z.]+"|alsa_(input|output)' || ! wpctl inspect @DEFAULT_AUDIO_SOURCE@ | grep -q fake-mic; then
  echo "refusing to start: a real microphone or speaker is in reach"; exit 9
fi
dbus-update-activation-environment --all 2>/dev/null
gsettings set org.gnome.desktop.interface enable-animations false
gsettings set org.gnome.shell welcome-dialog-last-shown-version 99
gnome-shell --headless --virtual-monitor 1600x1000 --unsafe-mode --wayland-display "$DISPLAY_NAME" &
shell=$!
for _ in $(seq 100); do [ -S "$XDG_RUNTIME_DIR/$DISPLAY_NAME" ] && break; sleep .2; done; sleep 4
python3 -c 'import json,os; json.dump(dict(os.environ), open(os.environ["STATE"]+"/env.json","w"))'
wait $shell
"""

# Keeps WirePlumber from opening this computer's own sound and camera devices.
NO_HARDWARE = """wireplumber.profiles = {
  main = {
    monitor.alsa = disabled
    monitor.alsa-midi = disabled
    monitor.bluez = disabled
    monitor.bluez-midi = disabled
    monitor.libcamera = disabled
    monitor.v4l2 = disabled
  }
}
"""

KEYS = {"ctrl": 29, "shift": 42, "alt": 56, "super": 125, "enter": 28, "return": 28, "escape": 1, "tab": 15, "space": 57, "backspace": 14, "delete": 111,
        "insert": 110, "up": 103, "down": 108, "left": 105, "right": 106, "home": 102, "end": 107}
for row, first in (("1234567890-=", 2), ("qwertyuiop[]", 16), ("asdfghjkl;'", 30), ("zxcvbnm,./", 44)):
    KEYS.update({key: first + i for i, key in enumerate(row)})

SETUP = """const {Clutter,GLib}=imports.gi; if(!globalThis._vk){const s=Clutter.get_default_backend().get_default_seat();
globalThis._vk=s.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE); globalThis._vp=s.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);}
const t=()=>GLib.get_monotonic_time(); """


def env():
    if not ENV.exists():
        sys.exit("No session is running. Start one first: linux-session.py up")
    found = json.loads(ENV.read_text())
    found["WAYLAND_DISPLAY"] = DISPLAY_NAME
    for line in SHELL_LOG.read_text(errors="replace").splitlines():
        if "Using public X11 display" in line:
            found["DISPLAY"] = line.split("Using public X11 display ")[1].split(",")[0].strip()
    auth = sorted(RUNTIME.glob(".mutter-Xwaylandauth.*"), key=lambda file: file.stat().st_mtime)
    if auth:
        found["XAUTHORITY"] = str(auth[-1])
    return found


def shell(code):
    """Runs JavaScript in the session's GNOME Shell and returns what it evaluates to."""
    call = ["gdbus", "call", "--session", "-d", "org.gnome.Shell", "-o", "/org/gnome/Shell", "-m", "org.gnome.Shell.Eval", SETUP + code]
    answer = subprocess.run(call, env=env(), capture_output=True, text=True)
    if not answer.stdout.startswith("(true"):
        sys.exit(answer.stdout + answer.stderr)
    return answer.stdout.strip()[len("(true, '"):-len("')")]


def stop(name):
    file = STATE / f"{name}.pid"
    if not file.exists():
        return
    try:
        os.killpg(int(file.read_text()), signal.SIGTERM)
        time.sleep(1)
    except ProcessLookupError:
        pass
    file.unlink()


def start(name, command, environment, log):
    with open(log, "ab") as out:
        child = subprocess.Popen(command, env=environment, stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True)
    (STATE / f"{name}.pid").write_text(str(child.pid))
    return child


def up():
    down()
    home = HOME
    for folder in (STATE, home / ".local/share", home / ".config", home / ".cache", home / "Pictures", home / ".config/wireplumber/wireplumber.conf.d", RUNTIME):
        folder.mkdir(parents=True, exist_ok=True)
    (home / ".config/wireplumber/wireplumber.conf.d/no-hardware.conf").write_text(NO_HARDWARE)
    RUNTIME.chmod(0o700)
    keep = {name: os.environ[name] for name in ("PATH", "LANG", "USER", "LOGNAME", "SHELL", "XDG_DATA_DIRS") if name in os.environ}
    environment = keep | {
        "HOME": str(home), "STATE": str(STATE), "DISPLAY_NAME": DISPLAY_NAME, "XDG_RUNTIME_DIR": str(RUNTIME), "PIPEWIRE_RUNTIME_DIR": str(RUNTIME),
        "PULSE_SERVER": f"unix:{RUNTIME}/pulse/native", "XDG_SESSION_TYPE": "wayland", "XDG_CURRENT_DESKTOP": "ubuntu:GNOME",
        "LIBGL_ALWAYS_SOFTWARE": "1", "EAVESY_NO_TELEMETRY": "1",
    }
    child = start("session", ["dbus-run-session", "--", "bash", "-c", INSIDE], environment, SHELL_LOG)
    for _ in range(120):
        if ENV.exists():
            print("The desktop is up.")
            return
        if child.poll() is not None:
            break
        time.sleep(0.5)
    sys.exit("The desktop didn't start:\n" + SHELL_LOG.read_text(errors="replace")[-2000:])


def printed():
    """A release build logs to its own files and prints next to nothing."""
    files = [APP_LOG, *sorted(HOME.glob(".local/share/com.eavesy.desktop/logs/*.log"))]
    return "".join(file.read_text(errors="replace") for file in files if file.exists())


def run(words):
    extra = dict(word.split("=", 1) for word in words if "=" in word)
    program = next((word for word in words if "=" not in word), str(APP))
    stop("app")
    for file in HOME.glob(".local/share/com.eavesy.desktop/logs/*.log"):
        file.unlink()
    APP_LOG.write_text("")
    child = start("app", [program], env() | extra, APP_LOG)
    for _ in range(60):
        time.sleep(0.5)
        if "web view is running" in printed():
            time.sleep(1)
            print("Eavesy is running.")
            return
        if child.poll() is not None:
            break
    sys.exit("Eavesy didn't start:\n" + printed()[-3000:])


def down():
    stop("app")
    stop("session")
    shutil.rmtree(STATE, ignore_errors=True)
    shutil.rmtree(HOME, ignore_errors=True)
    shutil.rmtree(RUNTIME, ignore_errors=True)


def main():
    if len(sys.argv) < 2 or sys.argv[1] in ("-h", "--help", "help"):
        print(__doc__)
        return
    command, words = sys.argv[1], sys.argv[2:]
    if command == "up":
        up()
    elif command == "down":
        down()
    elif command == "run":
        run(words)
    elif command == "logs":
        print(printed(), end="")
    elif command == "exec":
        sys.exit(subprocess.run(words, env=env()).returncode)
    elif command == "play":
        sys.exit(subprocess.run(["pw-play", "--target", "mic-in", words[0]], env=env()).returncode)
    elif command == "shot":
        file = pathlib.Path(words[0]).resolve()
        call = ["gdbus", "call", "--session", "-d", "org.gnome.Shell", "-o", "/org/gnome/Shell/Screenshot", "-m", "org.gnome.Shell.Screenshot.Screenshot"]
        subprocess.run(call + ["false", "false", str(file)], env=env(), check=True, stdout=subprocess.DEVNULL)
        print(file)
    elif command == "wins":
        seen = shell("JSON.stringify(global.get_window_actors().map(a=>{const w=a.meta_window,r=w.get_frame_rect();return [w.get_title(),r.x,r.y,r.width,r.height,w.is_above(),w.has_focus()].join('  ')}).join('|'))")
        print(seen.replace("\\", "").strip('"').replace("|", "\n"))
    elif command == "move":
        shell(f"_vp.notify_absolute_motion(t(),{float(words[0])},{float(words[1])});1")
    elif command == "click":
        shell(f"_vp.notify_absolute_motion(t(),{float(words[0])},{float(words[1])}); GLib.timeout_add(0,80,()=>{{_vp.notify_button(t(),1,1);"
              "GLib.timeout_add(0,60,()=>{_vp.notify_button(t(),1,0);return false;});return false;});1")
    elif command == "key":
        codes = [KEYS[key] for key in words[0].lower().split("+")]
        shell("".join(f"_vk.notify_key(t(),{code},1);" for code in codes) + "".join(f"_vk.notify_key(t(),{code},0);" for code in reversed(codes)) + "1")
    elif command == "type":
        shell("".join(f"_vk.notify_keyval(t(),{ord(letter)},1);_vk.notify_keyval(t(),{ord(letter)},0);" for letter in " ".join(words)) + "1")
    else:
        sys.exit(f"Unknown command: {command}\n{__doc__}")


main()
