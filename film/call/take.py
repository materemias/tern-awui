"""Films a real agent call on a real Android phone with tern-awui+ for docs/call.{gif,mp4}.

    python3 film/call/take.py [WORK] [BLOCK]   (default /tmp/tern-awui-film-call; BLOCK: an omp already open there)

Needs the tern-awui service, TERN_AWUI_FILM_HOST (the host name the service answers to, e.g. the
machine's tailnet name) and TERN_AWUI_FILM_LOGIN (an allowed Tailscale login), Tern, a phone on adb with tern-awui+ registered, and call.json limits
that allow another call (lower minMinutesBetween while filming, then put it back). It writes an
invented deploy log into a fresh ~/scratch/billing-service-* folder of its own, opens omp there in
a new Tern tab (or uses BLOCK) and asks it to read the log and call if the deploy failed. It locks the phone and waits for the ring; screenrecord
won't start while the display is off, so recording starts with the ring, once the ringing screen
names the prompted session (else it aborts without a tap). It taps Mute, then Answer,
waits until the voice has spoken and its transcript stops growing, and taps Hang up. It writes
WORK/take.mp4 and WORK/take.json (host times of the ring and each tap, in device pixels);
film/call/cut.py turns them into a timeline for film/compose.py.

The take never wakes the phone itself: its lock screen shows notifications.
"""

import html
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

WORK = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/tern-awui-film-call")
API = "http://127.0.0.1:4380/api/state"


def setting(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise SystemExit(f"{name} is not set (see the docstring)")
    return value


PROMPT = (
    "Read {log} from tonight's billing deploy. If the deploy failed, call me right away with call_user: "
    "I want to decide about the rollback myself. Write and speak English only."
)
REMOTE = "/sdcard/tern-awui-call.mp4"
LISTEN_S = 60  # the longest the answered call runs before the hang up

DEPLOY_LOG = """\
02:00:03 deploy billing-api v2.41.0 -> prod (eu-west), started by nightly pipeline
02:00:41 build ok: billing-api:2.41.0
02:01:12 canary 1/6 healthy
02:02:10 migration 0193_split_invoice_lines: started
02:06:55 migration 0193_split_invoice_lines: FAILED: lock timeout on invoice_lines after 300 s
02:06:56 deploy failed, rolling back to v2.40.3
02:07:30 rollback: 3 of 6 pods on v2.40.3, 3 still on v2.41.0
02:07:31 rollback paused: invoice_lines_v2 is half filled (1,204,331 of 2,950,112 rows)
02:07:31 rollback needs a decision: drop invoice_lines_v2 and finish the rollback, or keep it and retry the migration
"""


def run(*cmd: str, timeout: float = 20) -> str:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=True).stdout


def adb(*args: str, timeout: float = 20) -> str:
    return run("adb", "shell", *args, timeout=timeout)


def state() -> dict:
    headers = {"host": setting("TERN_AWUI_FILM_HOST"), "tailscale-user-login": setting("TERN_AWUI_FILM_LOGIN")}
    request = urllib.request.Request(API, headers=headers)
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.load(response)


def session_ready(block: str) -> bool:
    for project in state()["projects"]:
        for item in project["items"]:
            if item.get("block") == block and (item.get("agent") or {}).get("sessionId"):
                return True
    return False


def focus() -> str:
    return adb("dumpsys", "window", "displays", timeout=10)


def ui() -> str:
    """The screen's view tree; a dump that finds the screen busy is retried once."""
    adb("rm", "-f", "/sdcard/tern-awui-ui.xml")
    for _ in range(2):
        dump = subprocess.run(["adb", "shell", "uiautomator", "dump", "/sdcard/tern-awui-ui.xml"], capture_output=True, text=True, timeout=30)
        if "dumped to" in dump.stdout:
            return adb("cat", "/sdcard/tern-awui-ui.xml")
    return ""


def transcript(xml: str) -> str:
    """The call strip's transcript: the longest text after the Hang up button."""
    at = xml.find('content-desc="Hang up"')
    texts = re.findall(r'text="([^"]+)"', xml[at:]) if at >= 0 else []
    return max(texts, key=len, default="") if any(len(t) > 30 for t in texts) else ""


def find(xml: str, label: str) -> tuple[int, int, int, int] | None:
    """The bounds of the first node whose text or content-desc is `label`, in device pixels."""
    for node in re.finditer(r"<node [^>]*>", xml):
        attrs = node.group(0)
        if f'text="{label}"' in attrs or f'content-desc="{label}"' in attrs:
            return tuple(map(int, re.search(r'bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', attrs).groups()))
    return None


def title(block: str) -> str:
    """The prompted session's title, as the ringing screen names it."""
    for project in state()["projects"]:
        for item in project["items"]:
            if item.get("block") == block:
                return item.get("title") or ""
    return ""


def main():
    setting("TERN_AWUI_FILM_HOST"), setting("TERN_AWUI_FILM_LOGIN")  # before the phone or Tern is touched
    WORK.mkdir(parents=True, exist_ok=True)
    scratch = Path.home() / "scratch"
    scratch.mkdir(exist_ok=True)
    project = Path(tempfile.mkdtemp(prefix="billing-service-", dir=scratch))
    log = project / "deploy.log"
    log.write_text(DEPLOY_LOG)
    events: list[dict] = []
    t0 = time.time()
    now = lambda: time.time() - t0

    def tap(label: str, box: tuple[int, int, int, int]):
        x, y = (box[0] + box[2]) // 2, (box[1] + box[3]) // 2
        events.append({"t": now(), "kind": "tap", "label": label, "x": x, "y": y, "box": box})
        time.sleep(0.22)
        adb("input", "tap", str(x), str(y))

    adb("input", "keyevent", "KEYCODE_SLEEP")
    if len(sys.argv) > 2:
        block = sys.argv[2]
    else:
        block = str(json.loads(run("tern", "new", "tab", "--cwd", str(project), "--json", "--", "omp"))["block"])
    print("omp in block", block)
    deadline = time.time() + 240
    while not session_ready(block):
        if time.time() > deadline:
            raise SystemExit("omp never reported a session")
        time.sleep(1)
    time.sleep(2)

    run("tern", "send", block, "text", PROMPT.format(log=log))
    run("tern", "send", block, "keys", "Enter")
    events.append({"t": now(), "kind": "prompt"})

    deadline = time.time() + 150
    while "IncomingCallActivity" not in focus():
        if time.time() > deadline:
            raise SystemExit("the phone never rang")
        time.sleep(0.2)
    # Another session's call (or someone else's) must not be filmed or tapped.
    xml = ui()
    name = title(block)
    if not name or html.escape(name) not in xml:  # shown as the title, after the tag if there is one
        raise SystemExit(f"the ringing call isn't block {block}'s ({name!r} not on the ringing screen)")
    # screenrecord refuses to start while the display is off, so it starts with the ring. `exec`
    # keeps the shell's pid, printed first, for screenrecord: only this take's recorder is stopped.
    recorder = subprocess.Popen(
        ["adb", "shell", f"echo $$; exec screenrecord --bit-rate 20000000 --size 1080x2376 --time-limit 170 {REMOTE}"],
        stdout=subprocess.PIPE,
        text=True,
    )
    pid = recorder.stdout.readline().strip()

    def stop():
        if recorder.poll() is None:
            if pid.isdigit():
                run("adb", "shell", "kill", "-INT", pid)
            else:
                recorder.kill()
            recorder.wait(timeout=20)

    try:
        if not pid.isdigit():
            raise SystemExit("screenrecord didn't start")
        ring = now()
        events.append({"t": ring, "kind": "ring"})
        print(f"ringing at {ring:.1f} s")
        (WORK / "ui-ring.xml").write_text(xml)
        mute, answer = find(xml, "Mute"), find(xml, "Answer")
        if not mute or not answer:
            raise SystemExit("no Mute or Answer button on the ringing screen")
        time.sleep(max(0, ring + 4.5 - now()))
        tap("Mute", mute)
        time.sleep(max(0, ring + 8 - now()))
        tap("Answer", answer)
        answered = now()

        # Waits until the voice has spoken and its transcript stopped growing, then hangs up where the
        # button is now: the call strip grows with the transcript, moving the button up.
        said, still = "", 0
        while now() < answered + LISTEN_S and still < 2:
            time.sleep(1)
            xml = ui()
            if not xml:
                continue
            text = transcript(xml)
            still = still + 1 if text and text == said else 0
            said = text
        events.append({"t": now(), "kind": "spoken", "text": said})
        time.sleep(1)
        for _ in range(4):
            xml = ui()
            if not xml:
                continue
            hang_up = find(xml, "Hang up")
            if not hang_up:
                break
            (WORK / "ui-call.xml").write_text(xml)
            tap("Hang up", hang_up)
            time.sleep(1.5)
        else:
            raise SystemExit("the call didn't end")
        time.sleep(2)
        events.append({"t": now(), "kind": "stop"})
        stop()
        time.sleep(1)
        run("adb", "pull", REMOTE, str(WORK / "take.mp4"), timeout=120)
    finally:
        stop()
        adb("rm", "-f", REMOTE)
    close = find(ui(), "Close")
    if close:
        adb("input", "tap", str((close[0] + close[2]) // 2), str((close[1] + close[3]) // 2))
    adb("input", "keyevent", "KEYCODE_SLEEP")
    (WORK / "take.json").write_text(json.dumps({"block": block, "events": events}, indent=1))
    print(f"-> {WORK / 'take.mp4'}, {WORK / 'take.json'}; omp ran in block {block}")


if __name__ == "__main__":
    main()
