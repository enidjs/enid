#!/bin/sh
# Subsets the bundled fonts' source files to Latin and writes them to fonts/<font>/ as woff2.
# The sources, their commits, and their SHA-256 are in fonts/README.md.
#
# Run: sh scripts/subset-fonts.sh <folder with the source files>, then pnpm fonts.
# Needs pyftsubset (fonttools) with brotli: python3 -m pip install --user fonttools brotli
set -eu
src=$1
out=$(cd "$(dirname "$0")/.." && pwd)/fonts
# Basic Latin, Latin-1, Latin Extended-A, the spacing and combining marks Latin text uses,
# general punctuation, the euro, trademark, arrows, minus, and the replacement character.
unicodes="U+0000-017F,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2190-2193,U+2212,U+2215,U+FEFF,U+FFFD"
subset() {
  pyftsubset "$1" --output-file="$2" --flavor=woff2 --unicodes="$unicodes" \
    --layout-features='*' --name-IDs='*' --name-languages='*' --notdef-outline
}
mkdir -p "$out/open-runde" "$out/noto-serif-display"
for pair in Regular:400 Medium:500 Semibold:600 Bold:700; do
  subset "$src/OpenRunde-${pair%%:*}.woff2" "$out/open-runde/open-runde-${pair##*:}.woff2"
done
# The variable font keeps overlapping contours: flag them, or FreeType drops their overlaps.
subset "$src/NotoSerifDisplay[wdth,wght].ttf" "$out/noto-serif-display/noto-serif-display.woff2"
python3 "$(dirname "$0")/set-overlap-flags.py" "$out/noto-serif-display/noto-serif-display.woff2"
cp "$src/OpenRunde-LICENSE.txt" "$out/open-runde/OFL.txt"
cp "$src/NotoSerifDisplay-OFL.txt" "$out/noto-serif-display/OFL.txt"
ls -l "$out"/*/
