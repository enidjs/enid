"""Sets the overlap flags on every glyph of a font, in place (as gftools fix-font does).

A variable font keeps overlapping contours. FreeType (Chrome on Linux and Android) draws them
correctly only when a glyph says so: OVERLAP_SIMPLE on a simple glyph's first point, or
OVERLAP_COMPOUND on a composite glyph's first component. Without them, the parts where
contours overlap can drop out (the arms of a bold F, the bar of an A).

Run: python3 scripts/set-overlap-flags.py <font file>
"""
import sys

from fontTools.ttLib import TTFont
from fontTools.ttLib.tables._g_l_y_f import OVERLAP_COMPOUND, flagOverlapSimple

path = sys.argv[1]
font = TTFont(path)
glyf = font["glyf"]
for name in glyf.keys():
    glyph = glyf[name]
    if glyph.isComposite():
        glyph.components[0].flags |= OVERLAP_COMPOUND
    elif glyph.numberOfContours > 0:
        glyph.flags[0] |= flagOverlapSimple
font.save(path)
