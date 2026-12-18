# Brand files for the docs site

These are the Enid logo files the docs site uses, copied unchanged from the logo work in commit
`982e24a` ("Brand: Enid logo in insular script", `docs/brand/logo/insular/`), which says how each
file is meant to be used. The site uses:

| File | Where |
|---|---|
| `enid-insular-wordmark.svg` | The header, inlined so its colours follow light and dark mode |
| `enid-insular-initial.svg` | The home page, inlined: "Єnid" with the scribe's dotting |
| `enid-insular-favicon.svg`, `enid-insular-icon-32.png` | The browser tab |
| `enid-insular-icon-180.png` | The Apple touch icon |

The rules the site keeps, from that work:

- Red (rubric, `#B8351A`; `#E0603F` on ink) is only for the breath dot and the dotting, never the letters.
- Only the breath dot moves, on a 4.6-second cycle, and it keeps still under `prefers-reduced-motion`.
- Body text is Charis (the site falls back to Charter, its ancestor, and then to Georgia); the insular
  script is only for the logo.
- Colours: ink `#1C1712`, rubric `#B8351A`, rubric on ink `#E0603F`, vellum `#F6F1E7`.

The letters are drawn from Uncial Antiqua (SIL Open Font License 1.1, `OFL-UncialAntiqua.txt`) and
are outlined paths, so no font is loaded.
