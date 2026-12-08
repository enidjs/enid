# Bundled fonts

The fonts a theme can name besides the system stacks (`BUNDLED_FONTS` in `@enidjs/core`). The
site serves them from its own origin at `/_enid/fonts/<file>`; nothing is fetched from another
host. Each is under the SIL Open Font License 1.1 (its `OFL.txt` beside it). Neither licence
names a Reserved Font Name, so the subsets below may keep the fonts' names.

| Font | Files | Source | Licence |
|---|---|---|---|
| Open Runde 1.0.1, by Laurids Kern (a rounded Inter) | `open-runde/open-runde-{400,500,600,700}.woff2` | [lauridskern/open-runde](https://github.com/lauridskern/open-runde) at commit `3e7ed7f3cdfa5523766db7e430066472615fc935`, `src/web/OpenRunde-{Regular,Medium,Semibold,Bold}.woff2` | `open-runde/OFL.txt` (the repository's `LICENSE.txt`) |
| Noto Serif Display, by the Noto Project Authors, variable in weight (100 to 900) and width (62.5% to 100%) | `noto-serif-display/noto-serif-display.woff2` | [google/fonts](https://github.com/google/fonts) at commit `a559a6efcfed22bf50219f52ecefcf20b9522408`, `ofl/notoserifdisplay/NotoSerifDisplay[wdth,wght].ttf` (upright only) | `noto-serif-display/OFL.txt` |

SHA-256 of the source files:

```text
da42a03569a63e4ae09ea2943bd530fce8bbf72ea4609618232c86f54c705e76  OpenRunde-Regular.woff2
169d786a5984c8a9d6f5ee4b019ae882a3a2e9896a44e2c28f8d5b9bab12555e  OpenRunde-Medium.woff2
51bb1591ab0b4b4c423165ce00b424293e0d87839a3b22027077b03323c097ae  OpenRunde-Semibold.woff2
9a64eabe53890050c4606ca2def75c0f7b78e5bfb1e45b1ee59951f30ceae79a  OpenRunde-Bold.woff2
262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a  OpenRunde LICENSE.txt
4b661adcf6a5d38bf5befdc4d976e8a7238a4aeb57e62c1c1a67775380a09df9  NotoSerifDisplay[wdth,wght].ttf
5e0da210fb04058a8c0087985d2d456b931c2579811a49655721d3cf0c36b6d6  NotoSerifDisplay OFL.txt
```

## How the files here were made

Each source is subset to Latin (Basic Latin, Latin-1, Latin Extended-A, general punctuation, and
a few symbols) with all its OpenType features and, for Noto, both variation axes, and written as
woff2 by fonttools 4.60. Noto Serif Display, a variable font with overlapping contours, also
gets the overlap flags on every glyph (`scripts/set-overlap-flags.py`, as `gftools fix-font`
does): without them FreeType, which Chrome uses on Linux and Android, drops the overlaps, such
as the arms of a bold F. Characters outside the subset fall back to the system stack behind the
font. The result is about 34 KB per Open Runde weight and 133 KB for Noto Serif Display.

1. Download the source files above into a folder, and check their SHA-256.
2. `sh scripts/subset-fonts.sh <that folder>` (needs `pyftsubset` with brotli: `python3 -m pip install --user fonttools brotli`). It is deterministic: the same sources give the same bytes.
3. `pnpm --filter @enidjs/react fonts`, which embeds the files in `src/fonts-data.ts` and their hashes in `src/fonts-manifest.ts`. `pnpm test` fails if those are out of date.

To add a font: it must be under the OFL (or another licence that allows bundling and
subsetting), named in `BUNDLED_FONTS` in `packages/core/src/theme.ts` with its files, and
listed here and in `THIRD-PARTY-NOTICES.md`.
