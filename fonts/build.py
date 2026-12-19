"""Build PiReviewIcons.ttf from @primer/octicons 19.44.0 (see LICENSE-Octicons.txt).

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


def main():
    # The SVG's ink spans x=0..16, y=1..16. Flip y and center it in the line.
    scale = 144
    top = (ASCENT + DESCENT + 17 * scale) / 2
    pen = TTGlyphPen(None)
    SVGPath(HERE / "code-review-16.svg").draw(
        TransformPen(Cu2QuPen(pen, max_err=1), (scale, 0, 0, -scale, 0, top))
    )
    font = FontBuilder(EM, isTTF=True)
    font.setupGlyphOrder([".notdef", "code_review"])
    font.setupCharacterMap({0xF4AF: "code_review"})
    font.setupGlyf({".notdef": TTGlyphPen(None).glyph(), "code_review": pen.glyph()})
    font.setupHorizontalMetrics({".notdef": (ADVANCE, 0), "code_review": (ADVANCE, 0)})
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
