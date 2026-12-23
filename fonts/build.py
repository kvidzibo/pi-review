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
    # The SVG's ink spans x=0..16, y=1..16. Flip y and center it in the line.
    scale = 144
    top = (ASCENT + DESCENT + 17 * scale) / 2
    pen = TTGlyphPen(None)
    SVGPath(HERE / "code-review-16.svg").draw(
        TransformPen(Cu2QuPen(pen, max_err=1), (scale, 0, 0, -scale, 0, top))
    )
    # Original heavy marks, centered near y=709. Leave about half a cell
    # of the following space clear before the verdict text.
    glyphs = {
        ".notdef": TTGlyphPen(None).glyph(),
        "code_review": pen.glyph(),
        "check": polygon([
            (0, 710), (320, 1030), (680, 670), (1580, 1570), (1900, 1250), (680, 30),
        ]),
        "cross": polygon([
            (0, 1290), (320, 1610), (900, 1030), (1480, 1610), (1800, 1290), (1220, 710),
            (1800, 130), (1480, -190), (900, 390), (320, -190), (0, 130), (580, 710),
        ]),
        # Use the existing space before the count. Reverse the inner
        # triangle's winding to leave the exclamation mark on clear ground.
        "warning": polygon(
            [(0, -270), (1092, 1775), (2184, -270)],
            [(280, -110), (1904, -110), (1092, 1410)],
            [(960, 410), (950, 860), (1234, 860), (1224, 410)],
            [(960, 45), (960, 260), (1224, 260), (1224, 45)],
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
