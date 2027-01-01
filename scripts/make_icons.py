"""Generate the extension's PNG icons (icons/icon{16,32,48,128}.png).

Usage:  python scripts/make_icons.py
Requires Pillow (pip install pillow).

The icon is drawn at 1024x1024 and downsampled with Lanczos so the small
sizes stay smooth: a red rounded square with a bold white download glyph.
"""

from pathlib import Path

from PIL import Image, ImageDraw

MASTER = 1024
SS = 4  # supersampling factor for the working canvas
OUT_DIR = Path(__file__).resolve().parent.parent / "icons"
SIZES = (16, 32, 48, 128)

TOP = (239, 68, 68)      # #ef4444
BOTTOM = (200, 30, 30)   # #c81e1e
WHITE = (255, 255, 255, 255)


def draw_master() -> Image.Image:
    s = MASTER * SS
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))

    # Vertical gradient background: build a 1px-wide strip, then stretch it.
    strip = Image.new("RGBA", (1, s))
    sp = strip.load()
    for y in range(s):
        t = y / (s - 1)
        sp[0, y] = (
            round(TOP[0] + (BOTTOM[0] - TOP[0]) * t),
            round(TOP[1] + (BOTTOM[1] - TOP[1]) * t),
            round(TOP[2] + (BOTTOM[2] - TOP[2]) * t),
            255,
        )
    gradient = strip.resize((s, s), Image.NEAREST)

    # Rounded-square mask.
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, s - 1, s - 1], radius=round(0.23 * s), fill=255)
    img.paste(gradient, (0, 0), mask)

    d = ImageDraw.Draw(img)

    def pt(nx: float, ny: float) -> tuple[int, int]:
        return (round(nx * s), round(ny * s))

    stroke = max(1, round(0.078 * s))
    cap_r = stroke / 2

    def stroke_path(points: list[tuple[float, float]], closed: bool = False) -> None:
        """Round-capped, round-joined polyline through normalized points."""
        pts = [pt(x, y) for x, y in points]
        d.line(pts, fill=WHITE, width=stroke, joint="curve")
        for x, y in pts:
            d.ellipse([x - cap_r, y - cap_r, x + cap_r, y + cap_r], fill=WHITE)
        if closed:
            d.line([pts[-1], pts[0]], fill=WHITE, width=stroke)

    # Tray: open-topped rounded U.
    r = 0.085
    stroke_path(
        [
            (0.275, 0.615),
            (0.275, 0.685),
            (0.275 + r * 0.35, 0.755 - r * 0.35),
            (0.355, 0.755),
            (0.645, 0.755),
            (0.725 - r * 0.35, 0.755 - r * 0.35),
            (0.725, 0.685),
            (0.725, 0.615),
        ]
    )

    # Arrow shaft + head.
    stroke_path([(0.5, 0.2), (0.5, 0.545)])
    stroke_path([(0.345, 0.405), (0.5, 0.56), (0.655, 0.405)])

    return img.resize((MASTER, MASTER), Image.LANCZOS)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    master = draw_master()
    for size in SIZES:
        icon = master.resize((size, size), Image.LANCZOS)
        icon.save(OUT_DIR / f"icon{size}.png", "PNG", optimize=True)
        print(f"wrote icons/icon{size}.png")


if __name__ == "__main__":
    main()
