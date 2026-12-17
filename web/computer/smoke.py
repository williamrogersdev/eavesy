"""Exercise the packaged graphical desktop, including a cold restore."""
import base64
import io
import json
import sys
import time
import urllib.request
import zipfile
from pathlib import Path
from PIL import Image

app = sys.argv[1]
source = "Company\tNote\nExample\t=1+2" if app == "calc" else "Draft\nExample"
saved = Path("/tmp/checkpoint")
reopening = saved.exists()


def call(op, **args):
    body = json.dumps(dict(op=op, id="test", **args)).encode()
    return urllib.request.urlopen("http://127.0.0.1:8080/", body, timeout=20).read()


for _ in range(60):
    try:
        try:
            call("frame")
        except urllib.error.HTTPError as error:
            assert error.code == 409
        else:
            raise AssertionError("A fresh desktop must report a missing document")
        result = call("prepare", app=app, content=source,
                      restore=base64.b64encode(saved.read_bytes()).decode() if reopening else None)
        break
    except urllib.error.HTTPError:
        raise
    except urllib.error.URLError:
        time.sleep(1)
else:
    raise RuntimeError("Desktop did not come up")
time.sleep(1)
frame = Image.open(io.BytesIO(call("frame")))
assert frame.size == (1280, 800) and frame.convert("L").getextrema()[0] < 60
xml = zipfile.ZipFile(io.BytesIO(result)).read("content.xml")
assert b"Example" in xml
if app == "calc":
    assert b"=1+2" in xml and b"table:formula" not in xml
if reopening:
    assert b"Eavesy" in xml and b"After review" in xml
    if app == "impress":
        assert xml.count(b"<draw:page ") == 2
else:
    addition = "After review\t=1+2" if app == "calc" else "After review\nEavesy"
    checkpoint = call("append", text=addition, row=2)
    updated = zipfile.ZipFile(io.BytesIO(checkpoint)).read("content.xml")
    assert b"After review" in updated and b"table:formula" not in updated
    if app == "impress":
        assert updated.count(b"<draw:page ") == 2
        saved.write_bytes(checkpoint)
        print(app, "saved")
        sys.exit(0)
    if app == "calc":
        call("key", key="Down")
        call("key", key="Down")
    call("type", text="Eavesy")
    call("key", key="Return")
    time.sleep(.4)
    data = call("save")
    assert b"Eavesy" in zipfile.ZipFile(io.BytesIO(data)).read("content.xml")
    saved.write_bytes(data)
print(app, "restored" if reopening else "saved")
