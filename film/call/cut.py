# /// script
# dependencies = ["pillow"]
# ///
"""Turns film/call/take.py's take into a timeline that film/compose.py renders as docs/call.{gif,mp4}.

    uv run film/call/cut.py [WORK]   (default /tmp/tern-awui-film-call)
    uv run film/compose.py WORK

The take is a screen recording that starts with the ring, and the host times of the taps. This
script lines the two up where Mute turns into Muted, keeps the parts WORK/cuts.json lists (the
voice waits for a hello, so the silence before it speaks goes; so does the lock screen after the
hang up, which shows the phone's notifications), drops the phone's own status bar (compose.py
draws one) and writes WORK/screen/<take> and WORK/timeline.json in the phone layout, with a caption per
step and a finger on each tap.
"""

import json
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

WORK = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/tern-awui-film-call")
FPS = 15
DEVICE_W = 1440  # the phone's width in pixels, which take.json's taps use
STATUS = 160  # the phone's status bar, in those pixels
PHONE = {"width": 412, "height": 860}  # CSS pixels: 1440 x (3168 - 160) at 412 wide
TRANSITION_MS = 1700
HOLD_END_S = 4.0  # the last frame stays this long: the hang up's caption, then the outro
OUTRO_AFTER_S = 1.4

take = json.loads((WORK / "take.json").read_text())
ring = next(e["t"] for e in take["events"] if e["kind"] == "ring")
taps = {e["label"]: e for e in take["events"] if e["kind"] == "tap"}


def take_key() -> str:
    """Names the recording: a new take gets new caches."""
    video = (WORK / "take.mp4").stat()
    return f"{video.st_mtime_ns}-{video.st_size}"


def extract() -> list[Path]:
    """take.mp4's frames, in WORK/shots/<take>; `.done` marks a finished extraction."""
    shots = WORK / "shots" / take_key()
    done = shots / ".done"
    if not done.exists():
        shots.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(WORK / "take.mp4"), "-vf", f"fps={FPS}", str(shots / "%05d.png")],
            check=True,
            timeout=600,
        )
        done.touch()
    return sorted(shots.glob("*.png"))


def lag(files: list[Path]) -> float:
    """Seconds from the host's ring to the video's first frame, found where Mute turns into Muted."""
    mute = taps["Mute"]
    scale = Image.open(files[0]).width / DEVICE_W
    box = tuple(round(v * scale) for v in mute["box"])
    region = lambda f: Image.open(f).convert("L").crop(box)
    tapped = mute["t"] + 0.22 - ring  # host seconds after the ring
    previous = region(files[0])
    for n, f in enumerate(files[1:], 1):
        current = region(f)
        if ImageStat.Stat(ImageChops.difference(previous, current)).mean[0] > 6 and n / FPS > tapped - 3:
            # The button changes about a tenth of a second after adb's tap lands.
            return tapped + 0.1 - n / FPS
        previous = current
    raise SystemExit("Mute never changed on screen")


def main():
    files = extract()
    shift = lag(files)  # video second = host second after the ring - shift
    video = lambda label: taps[label]["t"] - ring - shift
    mute, answer, hang_up = video("Mute"), video("Answer"), video("Hang up")
    # WORK/cuts.json: `keep`, the parts of the video to keep ([start, end) in video seconds), and
    # `voice`, the video second the voice starts to speak.
    cuts = json.loads((WORK / "cuts.json").read_text())
    keep, voice = cuts["keep"], cuts["voice"]
    captions = [
        (0.2, "Phone calls", "Your agent rings your locked phone."),
        (mute - 0.4, "Phone calls", "Not now? Mute the ring."),
        (answer - 0.4, "Phone calls", "Answer without unlocking."),
        (voice - 0.3, "Phone calls", "It tells you why it called."),
        (voice + 6, "Phone calls", "Read along as it speaks."),
        (hang_up - 0.4, "Phone calls", "Hang up when you're done."),
    ]

    def film_ms(v: float, snap: bool = False) -> float | None:
        """Where video second `v` lands in the film; a second that was cut is None, or with `snap`
        the start of the next part kept."""
        at = 0.0
        for a, b in keep:
            if a <= v < b or (snap and v < a):
                return (at + max(0, v - a)) * 1000
            at += b - a
        return None

    frames = []
    for n, f in enumerate(files):
        t = film_ms(n / FPS)
        if t is not None:
            frames.append({"t": t, "file": str(cropped(f))})
    if not frames:
        raise SystemExit(f"cuts.json: no part of `keep` {keep} lies inside the {len(files) / FPS:.1f} s video")
    last = frames[-1]
    for k in range(1, round(HOLD_END_S * FPS) + 1):
        frames.append({"t": last["t"] + k * 1000 / FPS, "file": last["file"]})

    events = [{"t": 0, "kind": "scene", "scene": "phone"}]
    for v, eyebrow, headline in captions:
        t = film_ms(max(0, v), snap=True)
        if t is None:
            raise SystemExit(f"caption {headline!r} comes after the last part kept")
        events.append({"t": t, "kind": "caption", "eyebrow": eyebrow, "headline": headline})
    for label in ("Mute", "Answer", "Hang up"):
        tap = taps[label]
        t = film_ms(video(label))
        if t is None:
            raise SystemExit(f"the {label} tap falls in a cut")
        css = PHONE["width"] / DEVICE_W
        events.append({"t": t, "kind": "tap", "surface": "phone", "x": tap["x"] * css, "y": (tap["y"] - STATUS) * css})
    outro = last["t"] + OUTRO_AFTER_S * 1000
    events.append({"t": outro, "kind": "caption", "eyebrow": "tern-awui", "headline": "Away from the desk. Still in charge."})
    events.append({"t": outro, "kind": "scene", "scene": "end"})
    events.sort(key=lambda e: e["t"])
    timeline = {"name": "call", "layout": "phone", "phone": PHONE, "dpr": 2, "transitionMs": TRANSITION_MS, "frames": {"phone": frames}, "events": events}
    (WORK / "timeline.json").write_text(json.dumps(timeline, indent=1))
    print(f"lag {shift:.2f} s; {len(frames)} frames, {frames[-1]['t'] / 1000:.1f} s -> {WORK / 'timeline.json'}")


def cropped(f: Path) -> Path:
    """The frame without the phone's status bar, kept per take (the shot's folder names it)."""
    out = WORK / "screen" / f.parent.name / f.name
    if not out.exists():
        out.parent.mkdir(parents=True, exist_ok=True)
        image = Image.open(f)
        top = round(STATUS * image.width / DEVICE_W)
        # Saved aside and renamed: a frame cut short by an interruption never counts as done.
        part = out.with_name(f"part-{f.name}")
        image.crop((0, top, image.width, image.height)).save(part, compress_level=1)
        part.replace(out)
    return out


if __name__ == "__main__":
    main()
