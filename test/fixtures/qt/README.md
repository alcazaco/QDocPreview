# A pinned slice of Qt

`corpus.js` and `examples.js` used to read a live Qt checkout. That meant they only
ran on a machine that had one, and that a change in Qt — a corrected `\sa`, a new
example screenshot — moved their numbers without anything in the extension having
changed. They read this tree instead, so the sweeps run anywhere and a moved number
means a moved parser.

Layout mirrors a Qt checkout, because the paths inside the `.qdocconf` files are
relative and have to resolve unchanged.

## Revisions

Copied unmodified, under Qt's own licences, from:

| Repository | Describe | Commit |
| --- | --- | --- |
| `qtbase` | v6.12.0-beta1-1292-g03dfb9ac569 | `03dfb9ac5693e7cb753eff28b49b939cc92f5b8e` |
| `qtdeclarative` | v6.0.0-beta5-18991-gcc2f32cf47 | `cc2f32cf473016f56102970a3e2d2e8e9fbac0a3` |
| `qtdoc` | v6.0.0-beta5-3134-g58e6dcf71 | `58e6dcf71d2d1308b92448513583e3f0e3120dab` |
| `qttools` | v6.0.0-beta5-3442-g9d5d05b41 | `9d5d05b4181131e470a2a4d39a2cb002853969b5` |

## What is here

332 files, 8.8 MB. Not a sample — each group is here for a reason:

- **The 26 files that produce a diagnostic**, so the counts `corpus.js` compares
  against are pinned to real Qt markup rather than to markup invented for a test.
- **Enough further files to use every QDoc command** the extension recognises and Qt
  actually writes: 159 of the 176 in `src/doc/commands.js`. The other 17 (`\cpp`,
  `\sidebar`, `\footnote`, `\union`, the `\endsection…` family, …) appear nowhere in
  the eight modules swept, and are covered by `test/run-tests.js` instead.
- **A dozen files per module**, densest documentation first, so every `.qdocconf`
  carries real traffic instead of the one file the command coverage needed.
- **`\example` documentation for all 12 configurations** that govern any, weighted
  towards examples whose images `imagedirs` alone cannot find — that asymmetry is the
  entire point of `examples.js`.
- **Everything the above reads while rendering**: the `.qdocconf` include chain,
  `qtbase/doc/global` and `qtbase/doc/config`, snippets, `\include` fragments, images.

`qtbase/doc/global` doubles as `QT_INSTALL_DOCS`; the harnesses point at it
themselves, so no environment variable is needed.

## Adding to it

Copy the file in at the same relative path, together with anything it quotes,
includes or shows, then re-run the sweep and update the baseline in
`test/harness/baseline.json`. A file whose configuration is not already here needs
that `.qdocconf` and its include chain as well.
