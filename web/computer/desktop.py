"""One offline LibreOffice desktop per container. No URL, path or command inputs."""
import base64
import json
import signal
import subprocess
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import uno

# Hard ceiling independent of the worker, including during outages.
signal.alarm(23 * 60)
subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1280x800x24", "-nolisten", "tcp"])
for _ in range(100):
    if Path("/tmp/.X11-unix/X99").exists():
        break
    time.sleep(.05)
subprocess.Popen(["openbox", "--config-file", "/etc/xdg/openbox/rc.xml"])
pipe = "pipe,name=eavesy;urp;"
profile = Path.home() / ".config/libreoffice/4/user"
profile.mkdir(parents=True, exist_ok=True)
(profile / "registrymodifications.xcu").write_text("""<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="ShowTipOfTheDay" oor:op="fuse"><value>false</value></prop></item>
</oor:items>""")
subprocess.Popen(["soffice", "--norestore", "--nolockcheck", "--nofirststartwizard",
                  "--nodefault", "--nologo", "--accept=" + pipe])
local = uno.getComponentContext()
resolver = local.ServiceManager.createInstanceWithContext("com.sun.star.bridge.UnoUrlResolver", local)
for _ in range(200):
    try:
        remote = resolver.resolve("uno:" + pipe + "StarOffice.ComponentContext")
        break
    except Exception:
        time.sleep(.1)
desktop = remote.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", remote)
document = None
job = None
path = None


def prop(name, value):
    item = uno.createUnoStruct("com.sun.star.beans.PropertyValue")
    item.Name = name
    item.Value = value
    return item


def prepare(body):
    global document, job, path
    if job:
        if job != body["id"]:
            raise ValueError()
        return
    sheet = body["app"] == "calc"
    path = Path.home() / ("Workspace.ods" if sheet else "Workspace.odt")
    if body.get("restore"):
        path.write_bytes(base64.b64decode(body["restore"], validate=True))
        # Never update linked data or run embedded macros on reopen.
        document = desktop.loadComponentFromURL(path.as_uri(), "_blank", 0, (
            prop("MacroExecutionMode", uno.Any("short", 0)), prop("UpdateDocMode", uno.Any("short", 0))))
    else:
        document = desktop.loadComponentFromURL("private:factory/" + ("scalc" if sheet else "swriter"), "_blank", 0, ())
        if sheet:
            table = document.Sheets.getByIndex(0)
            rows = [row.split("\t") for row in body["content"].split("\n")]
            width = max(map(len, rows))
            # String data via UNO, never formulas from an agent or public page.
            cells = table.getCellRangeByPosition(0, 0, width - 1, len(rows) - 1)
            cells.setDataArray(tuple(tuple(row + [""] * (width - len(row))) for row in rows))
            header = table.getCellRangeByPosition(0, 0, width - 1, 0)
            header.CellBackColor = 0x194B48
            header.CharColor = 0xFFFFFF
            header.CharWeight = 150.0
            for i in range(width):
                col = table.Columns.getByIndex(i)
                col.Width = min(9000, max(3000, 270 * max(len(r[i]) if i < len(r) else 0 for r in rows)))
            document.CurrentController.freezeAtPosition(0, 1)
        else:
            document.Text.setString(body["content"].replace("\n", "\r"))
        document.storeAsURL(path.as_uri(), (prop("Overwrite", True),))
    window = document.CurrentController.Frame.ContainerWindow
    window.setPosSize(0, 0, 1260, 750, 15)
    window.toFront()
    job = body["id"]


def xdo(*args):
    subprocess.run(["xdotool", *args], timeout=8, check=True)


def perform(body):
    if body["op"] == "prepare":
        prepare(body)
    if not job or body["id"] != job:
        raise ValueError()
    op = body["op"]
    if op in ("save", "prepare"):
        document.store()
        if path.stat().st_size > 1024 * 1024:
            raise ValueError()
        return path.read_bytes()
    if op == "click":
        xdo("mousemove", str(int(body["x"])), str(int(body["y"])), "click", "1")
    elif op == "key" and body["key"] in ("Return", "Escape", "Tab", "BackSpace", "Delete", "Left",
                                         "Right", "Up", "Down", "ctrl+z", "ctrl+y", "ctrl+b", "ctrl+a"):
        xdo("key", "--clearmodifiers", body["key"])
    elif op == "type" and 0 < len(body["text"]) <= 500:
        xdo("type", "--clearmodifiers", "--delay", "4", "--", body["text"])
    elif op != "frame":
        raise ValueError()
    if op != "frame":
        time.sleep(.1)
    subprocess.run(["scrot", "-o", "-q", "84", "screen.jpg"], check=True, timeout=5)
    return Path("screen.jpg").read_bytes()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        try:
            size = int(self.headers["Content-Length"])
            if not 0 < size <= 1600000 or self.path != "/":
                raise ValueError()
            payload = json.loads(self.rfile.read(size))
            # A replacement container can be alive without the old process.
            # Distinguish a lost document from a transient save or input error.
            if payload["op"] != "prepare" and (not job or payload["id"] != job):
                self.send_error(409)
                return
            data = perform(payload)
        except Exception as exc:
            print(type(exc).__name__, flush=True)
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
