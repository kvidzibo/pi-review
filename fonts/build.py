"""Build PiReviewIcons.ttf with the @primer/octicons 19.44.0 bubble (see LICENSE-Octicons.txt).

    uv run --with fonttools==4.69.1 fonts/build.py
"""

from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.svgLib import SVGPath

HERE = Path(__file__).parent
# Match Hack's line metrics and advance. Kitty lets the outline extend into
# the space after the icon without moving the text or changing its hit area.
EM, ASCENT, DESCENT, ADVANCE = 2048, 1901, -483, 1233


def polygon(*contours):
    pen = TTGlyphPen(None)
    for points in contours:
        pen.moveTo(points[0])
        for point in points[1:]:
            pen.lineTo(point)
        pen.closePath()
    return pen.glyph()


def main():
    # The 16-unit bubble nearly fills two cells (2466 units). Flip y and
    # place its top edge (SVG y=1) just below Hack's ascent.
    scale = 2450 / 16
    top = 1878 + scale
    pen = TTGlyphPen(None)
    SVGPath(HERE / "code-review-16.svg").draw(
        TransformPen(Cu2QuPen(pen, max_err=1), (scale, 0, 0, -scale, 0, top))
    )
    # Keep the verdicts a little narrower to leave a gap before the text.
    glyphs = {
        ".notdef": TTGlyphPen(None).glyph(),
        "code_review": pen.glyph(),
        "check": polygon([
            (0, 663), (381, 1044), (809, 615), (1879, 1686), (2260, 1305), (809, -146),
        ]),
        "cross": polygon([
            (0, 1414), (388, 1802), (1092, 1098), (1796, 1802), (2184, 1414), (1480, 710),
            (2184, 6), (1796, -382), (1092, 322), (388, -382), (0, 6), (704, 710),
        ]),
        # Use the existing space before the count. Reverse the inner
        # triangle's winding to leave the exclamation mark on clear ground.
        "warning": polygon(
            [(0, -307), (1145, 1837), (2290, -307)],
            [(294, -139), (1996, -139), (1145, 1454)],
            [(1007, 406), (996, 878), (1294, 878), (1283, 406)],
            [(1007, 23), (1007, 249), (1283, 249), (1283, 23)],
        ),
    }
    font = FontBuilder(EM, isTTF=True)
    font.setupGlyphOrder(list(glyphs))
    font.setupCharacterMap({0xF4AF: "code_review", 0x2714: "check", 0x2716: "cross", 0x26A0: "warning"})
    font.setupGlyf(glyphs)
    font.setupHorizontalMetrics({name: (ADVANCE, 0) for name in glyphs})
    font.setupHorizontalHeader(ascent=ASCENT, descent=DESCENT)
    font.setupNameTable({
        "familyName": "Pi Review Icons",
        "styleName": "Regular",
        "copyright": "Octicons code-review (c) 2026 GitHub Inc. (MIT), see LICENSE-Octicons.txt.",
    })
    font.setupOS2(sTypoAscender=ASCENT, sTypoDescender=DESCENT, usWinAscent=ASCENT, usWinDescent=-DESCENT)
    font.setupPost()
    # Keep rebuilds byte-identical.
    font.font["head"].created = font.font["head"].modified = 3_850_000_000
    font.font.recalcTimestamp = False
    font.save(HERE / "PiReviewIcons.ttf")


if __name__ == "__main__":
    main()
