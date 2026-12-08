#!/usr/bin/env python3
"""Turn the recorded phone videos into the finished ScrubSite walkthrough (1920x1080 MP4).

    npm run demo:record                  # records demo-output/0N-*.webm + .json
    npm run demo:compose                 # writes demo-output/scrubsite-walkthrough.mp4 (+ .srt)
    python3 scripts/demo/compose_walkthrough.py --logo path/to/logo.png   # use the real logo

Needs ffmpeg (with libass) and Pillow, plus the Inter font (fonts-inter on Ubuntu).
Each phone is laid on a light blue-green stage with its captions beside it, between a title card
and a closing card. The logo is a drawn placeholder until --logo (or DEMO_LOGO) points at the
real one.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 1920, 1080
FPS = 30
PHONE_W, PHONE_H = 430, 930
# Playwright pads the recording when its size is larger than the page, so keep only
# the page area (the CSS viewport, top-left) before scaling it into the phone.
CROP = os.environ.get("DEMO_CROP", "390:844")
PHONE_X, PHONE_Y = 300, 75
BEZEL = 14
NAVY = (11, 37, 64)
BLUE = (21, 144, 208)
GREEN = (16, 163, 110)
INK2 = (71, 92, 112)

SECTIONS = [
    ("01-customer-books", "Customer books"),
    ("02-cleaner", "Cleaner works"),
    ("03-customer-approves", "Customer approves"),
    ("04-company-hub", "Company runs the hub"),
]

FONT_DIRS = ["/usr/share/fonts/opentype/inter", "/usr/share/fonts/truetype/inter", "/Library/Fonts", str(Path.home() / ".fonts")]


def font(name: str, size: int) -> ImageFont.FreeTypeFont:
    for d in FONT_DIRS:
        for ext in (".otf", ".ttf"):
            p = Path(d) / f"{name}{ext}"
            if p.exists():
                return ImageFont.truetype(str(p), size)
    return ImageFont.truetype("DejaVuSans-Bold.ttf" if "Bold" in name else "DejaVuSans.ttf", size)


def run(cmd: list[str]) -> None:
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr[-4000:])
        raise SystemExit(f"command failed: {' '.join(cmd[:6])} ...")


# ── artwork ────────────────────────────────────────────────────────────────────

_BG: Image.Image | None = None


def stage_background() -> Image.Image:
    """Soft sky-to-mint gradient with a few faint bubbles."""
    global _BG
    if _BG is None:
        _BG = _draw_background()
    return _BG.copy()


def _draw_background() -> Image.Image:
    top, bottom = (232, 245, 252), (230, 247, 238)
    img = Image.new("RGB", (W, H))
    px = img.load()
    for y in range(H):
        for x in range(0, W, 1):
            k = (x / W) * 0.45 + (y / H) * 0.55
            px[x, y] = tuple(int(top[i] + (bottom[i] - top[i]) * k) for i in range(3))
    bubbles = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(bubbles)
    for cx, cy, r in [(1720, 160, 120), (1610, 300, 46), (1810, 860, 90), (140, 940, 70), (1500, 980, 34), (80, 120, 40)]:
        d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 255, 255, 70), outline=(255, 255, 255, 140), width=3)
    img = Image.alpha_composite(img.convert("RGBA"), bubbles)
    return img


def placeholder_logo(size: int) -> Image.Image:
    """A swap-me mark: blue-green rounded square, three bubbles and a swoosh."""
    s = size * 4
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    grad = Image.new("RGBA", (s, s))
    gp = grad.load()
    for y in range(s):
        for x in range(s):
            k = (x + y) / (2 * s)
            gp[x, y] = (int(BLUE[0] + (GREEN[0] - BLUE[0]) * k), int(BLUE[1] + (GREEN[1] - BLUE[1]) * k), int(BLUE[2] + (GREEN[2] - BLUE[2]) * k), 255)
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, s - 1, s - 1), radius=int(s * 0.26), fill=255)
    img.paste(grad, (0, 0), mask)
    d.arc((int(s * 0.16), int(s * 0.42), int(s * 0.86), int(s * 1.02)), start=200, end=330, fill=(255, 255, 255, 255), width=int(s * 0.07))
    for cx, cy, r in [(0.36, 0.36, 0.11), (0.58, 0.26, 0.07), (0.70, 0.44, 0.05)]:
        d.ellipse((s * (cx - r), s * (cy - r), s * (cx + r), s * (cy + r)), outline=(255, 255, 255, 255), width=int(s * 0.035))
    return img.resize((size, size), Image.LANCZOS)


def load_logo(path: str | None, size: int) -> Image.Image:
    if path and Path(path).exists():
        logo = Image.open(path).convert("RGBA")
        logo.thumbnail((size, size), Image.LANCZOS)
        return logo
    return placeholder_logo(size)


def draw_brand(img: Image.Image, logo: Image.Image, at: tuple[int, int], name: str, size: int) -> None:
    img.alpha_composite(logo, at)
    d = ImageDraw.Draw(img)
    f = font("Inter-Bold", size)
    d.text((at[0] + logo.width + int(size * 0.45), at[1] + logo.height // 2), name, font=f, fill=NAVY, anchor="lm")


def segment_stage(index: int, kicker: str, logo_path: str | None, brand: str) -> Image.Image:
    img = stage_background()
    d = ImageDraw.Draw(img)
    # Phone shadow, bezel is drawn in the overlay.
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        (PHONE_X - BEZEL + 16, PHONE_Y - BEZEL + 34, PHONE_X + PHONE_W + BEZEL + 16, PHONE_Y + PHONE_H + BEZEL + 30), radius=70, fill=(11, 37, 64, 70)
    )
    img.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(28)))
    draw_brand(img, load_logo(logo_path, 64), (900, 96), brand, 40)
    d.text((900, 255), f"{index:02d}  ·  {kicker.upper()}", font=font("Inter-SemiBold", 28), fill=GREEN)
    # Progress chips along the bottom.
    x = 900
    for i, (_, label) in enumerate(SECTIONS, start=1):
        active = i == index
        f = font("Inter-SemiBold", 22)
        tw = d.textlength(label, font=f)
        box = (x, 950, x + tw + 44, 996)
        d.rounded_rectangle(box, radius=23, fill=(BLUE if active else (255, 255, 255)), outline=None if active else (200, 222, 236), width=2)
        d.text((x + 22, 973), label, font=f, fill=(255, 255, 255) if active else INK2, anchor="lm")
        x = box[2] + 14
    return img


def phone_frame() -> Image.Image:
    """Opaque bezel with a transparent, rounded screen; it also hides the video's square corners."""
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((PHONE_X - BEZEL, PHONE_Y - BEZEL, PHONE_X + PHONE_W + BEZEL, PHONE_Y + PHONE_H + BEZEL), radius=62, fill=(17, 24, 32, 255))
    hole = Image.new("L", (W, H), 0)
    ImageDraw.Draw(hole).rounded_rectangle((PHONE_X, PHONE_Y, PHONE_X + PHONE_W, PHONE_Y + PHONE_H), radius=48, fill=255)
    alpha = img.getchannel("A")
    alpha.paste(0, mask=hole)
    img.putalpha(alpha)
    return img


def wrap(d: ImageDraw.ImageDraw, text: str, f: ImageFont.FreeTypeFont, width: int) -> list[str]:
    lines: list[str] = []
    for para in text.split("\n"):  # an explicit line break always breaks
        line = ""
        for word in para.split():
            trial = f"{line} {word}".strip()
            if d.textlength(trial, font=f) <= width:
                line = trial
            else:
                lines.append(line)
                line = word
        if line:
            lines.append(line)
    return lines


def title_card(logo_path: str | None, brand: str, headline: str, sub: str, small: str) -> Image.Image:
    img = stage_background()
    d = ImageDraw.Draw(img)
    logo = load_logo(logo_path, 200)
    img.alpha_composite(logo, ((W - logo.width) // 2, 230 + (200 - logo.height) // 2))
    d.text((W // 2, 520), brand, font=font("Inter-Bold", 96), fill=NAVY, anchor="mm")
    y = 620
    for line in wrap(d, headline, font("Inter-SemiBold", 44), 1300):
        d.text((W // 2, y), line, font=font("Inter-SemiBold", 44), fill=NAVY, anchor="mm")
        y += 58
    d.text((W // 2, y + 20), sub, font=font("Inter-Medium", 30), fill=INK2, anchor="mm")
    for i, line in enumerate(wrap(d, small, font("Inter-Regular", 22), 1400)):
        d.text((W // 2, 990 + i * 30), line, font=font("Inter-Regular", 22), fill=INK2, anchor="mm")
    return img


# ── captions ───────────────────────────────────────────────────────────────────

def ass_time(t: float) -> str:
    t = max(0.0, t)
    h = int(t // 3600)
    m = int((t % 3600) // 60)
    s = t % 60
    return f"{h}:{m:02d}:{s:05.2f}"


def srt_time(t: float) -> str:
    t = max(0.0, t)
    ms = int(round(t * 1000))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"


def write_ass(path: Path, cues: list[tuple[float, float, str]]) -> None:
    head = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Body,Inter Display,60,&H0040250B,&H00402500,&H00FFFFFF,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,7,900,150,330,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    lines = [head]
    for start, end, text in cues:
        safe = text.replace("{", "(").replace("}", ")")
        lines.append(f"Dialogue: 0,{ass_time(start)},{ass_time(end)},Body,,0,0,0,,{{\\fad(280,200)}}{safe}\n")
    path.write_text("".join(lines), encoding="utf-8")


# ── assembly ───────────────────────────────────────────────────────────────────

def still_clip(png: Path, seconds: float, out: Path) -> None:
    run([
        "ffmpeg", "-y", "-loop", "1", "-framerate", str(FPS), "-i", str(png), "-t", f"{seconds}",
        "-vf", f"fade=t=in:st=0:d=0.5,fade=t=out:st={seconds - 0.5}:d=0.5,format=yuv420p",
        "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-r", str(FPS), str(out),
    ])


def segment_clip(meta: dict, raw: Path, stage: Path, frame: Path, ass: Path, out: Path) -> float:
    start = max(0.0, float(meta["start"]) - 0.3)
    dur = float(meta["end"]) - start
    filt = (
        f"[1:v]trim=start={start:.3f}:duration={dur:.3f},setpts=PTS-STARTPTS,fps={FPS},crop={CROP}:0:0,scale={PHONE_W}:{PHONE_H}:flags=lanczos[ph];"
        f"[0:v][ph]overlay={PHONE_X}:{PHONE_Y}:shortest=1[a];[a][2:v]overlay=0:0[b];"
        f"[b]ass={ass.as_posix()},fade=t=in:st=0:d=0.45,fade=t=out:st={dur - 0.45:.3f}:d=0.45,format=yuv420p[v]"
    )
    run([
        "ffmpeg", "-y", "-loop", "1", "-framerate", str(FPS), "-i", str(stage), "-i", str(raw), "-loop", "1", "-framerate", str(FPS), "-i", str(frame),
        "-filter_complex", filt, "-map", "[v]", "-t", f"{dur:.3f}", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-r", str(FPS), str(out),
    ])
    return dur


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", default=os.environ.get("DEMO_OUT_DIR", "demo-output"))
    ap.add_argument("--logo", default=os.environ.get("DEMO_LOGO"))
    ap.add_argument("--brand", default=os.environ.get("DEMO_BRAND_NAME", "ScrubSite"))
    ap.add_argument("--version", default=os.environ.get("DEMO_APP_VERSION", ""))
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    root = Path(args.dir)
    work = root / "compose"
    work.mkdir(parents=True, exist_ok=True)
    out = Path(args.out) if args.out else root / "scrubsite-walkthrough.mp4"

    frame = work / "frame.png"
    phone_frame().save(frame)

    parts: list[Path] = []
    srt: list[str] = []
    clock = 0.0

    built_on = f"the working BrightClean app{f' (v{args.version})' if args.version else ''}"
    intro = work / "intro.png"
    title_card(args.logo, args.brand, "Every room, verified clean.\nLocal cleaning companies, one trusted app.", "Product walkthrough", "").save(intro)
    still_clip(intro, 4.0, work / "00-intro.mp4")
    parts.append(work / "00-intro.mp4")
    clock += 4.0

    for index, (name, label) in enumerate(SECTIONS, start=1):
        meta_path, raw = root / f"{name}.json", root / f"{name}.webm"
        if not meta_path.exists() or not raw.exists():
            print(f"skipping {name}: not recorded", file=sys.stderr)
            continue
        meta = json.loads(meta_path.read_text())
        start = max(0.0, float(meta["start"]) - 0.3)
        end = float(meta["end"])
        cues = [c for c in meta["cues"] if c["at"] >= start - 0.01]
        timed = []
        for i, c in enumerate(cues):
            t0 = c["at"] - start
            t1 = (cues[i + 1]["at"] - start) if i + 1 < len(cues) else (end - start)
            timed.append((t0, max(t0 + 0.5, t1 - 0.15), c["text"]))
            srt.append(f"{len(srt) + 1}\n{srt_time(clock + t0)} --> {srt_time(clock + t1)}\n{c['text']}\n")
        stage = work / f"{name}-stage.png"
        segment_stage(index, meta.get("kicker", label), args.logo, args.brand).save(stage)
        ass = work / f"{name}.ass"
        write_ass(ass, timed)
        clip = work / f"{name}.mp4"
        clock += segment_clip(meta, raw, stage, frame, ass, clip)
        parts.append(clip)

    outro = work / "outro.png"
    title_card(
        args.logo,
        args.brand,
        "Customers book. Verified cleaners deliver.\nLocal companies grow, hub by hub.",
        "ScrubSite for customers  ·  ScrubScene for cleaning companies",
        f"Recorded on {built_on} with the {args.brand} name and colours applied. Figures are simulated demo data and all fees are placeholders.",
    ).save(outro)
    still_clip(outro, 6.0, work / "99-outro.mp4")
    parts.append(work / "99-outro.mp4")

    listing = work / "parts.txt"
    listing.write_text("".join(f"file '{p.resolve().as_posix()}'\n" for p in parts))
    run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", "-movflags", "+faststart", str(out)])
    out.with_suffix(".srt").write_text("\n".join(srt), encoding="utf-8")
    print(f"wrote {out} ({out.stat().st_size / 1e6:.1f} MB) and {out.with_suffix('.srt').name}")


if __name__ == "__main__":
    main()
