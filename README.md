# QDocPreview

Live preview and linting for [QDoc](https://doc.qt.io/qt-6/qdoc-index.html)
documentation. The extension works like the Markdown preview, for `.qdoc`
files, `.qdocinc` fragments, and QDoc comments in C++ and QML sources.

## How to use

To preview a file, open it and press `Cmd+K V` (`Ctrl+K V`). The rendered
documentation appears beside the editor and updates as you type.

You can also open the preview with the Preview button, as you do for the
Markdown preview:

![The editor toolbar, with the Open Preview to the Side button beside a .qdoc
file](images/how-to-use.png)

You do not need the `qdoc` binary or a documentation build. The extension
reads your `.qdocconf` file and renders the file you are editing directly.

## What it does

- **Renders while you type**, side by side, and uses the editor's color theme.
- **Handles all QDoc file types**: `.qdoc` pages, QDoc comments in C++ and QML
  sources, and `.qdocinc` fragments.
- **Reads your `.qdocconf`** so that `\image`, `\snippet`, `\include`, and
  macros such as `\macos` and `\QtVersion` resolve as they do in the real
  build.
- **Lints your markup** in the Problems panel.
- **Scroll sync**: the preview follows the cursor, but only when the cursor
  moves to a different comment. Double-click the preview to jump back to the
  source.
- **Stays inactive in unrelated projects**: the extension is active only in
  workspace folders that contain a `.qdocconf` file, or under the folders
  listed in `qdocPreview.roots`.

## Linting

Every check is a **rule** with a level that you can change. You can turn off
one noisy rule and keep the other rules. The Problems panel shows the rule ID
beside each entry. The preview marks the markup where the problem occurs.

It reports:

- Unknown commands and undefined macros.
- Broken file references: images outside `imagedirs`, snippet files that do not
  exist, snippet markers that are absent, unresolvable `\include` targets.
- Problems in the `.qdocconf` file. The extension reports them on the
  offending line of the configuration file and lists them in the preview's
  status bar.
- Unterminated constructs, such as a missing `}`, `\endlist`, `\endcode`, or
  `\endtable`.
- `\li` outside a `\list` or `\table`, and stray `\end…` commands.
- Unrecognized `\list` style hints.
- `\sa` entries that are not separated by commas, `\a` names that are absent
  from the signature, and `\sa` entries that point to the documented item.
- A `\brief` that does not end with a full stop.
- Comments with no topic command, which QDoc also warns about.
- Images with no textual description.
- Deprecated commands such as `\bold` and `\i`.

To turn off a rule, set it to `off` in `qdocPreview.diagnostics.rules`. To
turn off all checks, set `qdocPreview.diagnostics.enabled` to `false`. The
description of `qdocPreview.diagnostics.rules` lists all 29 rules, grouped by
default level.

The extension still shows warnings that your `.qdocconf` file suppresses
through `spurious`. It shows them one level lower and labels them. The aim is
correct documentation, not a build without warnings. To change this behavior,
use `qdocPreview.diagnostics.suppressedByConfig`.

## Installation

**From the Marketplace:** search for *QDocPreview* in the Extensions view
(`Cmd+Shift+X` / `Ctrl+Shift+X`) and select **Install**, or install it from the
[Visual Studio Marketplace page](https://marketplace.visualstudio.com/items?itemName=AlexeiCazacov.qdocpreview).

**From a `.vsix` file:** download the latest release from the
[Releases page](https://github.com/alcazaco/QDocPreview/releases), then in
VS Code: **Extensions** → **⋯** → **Install from VSIX…** Use this method
if you cannot reach the Marketplace, or to try a specific version.

## Setup

After installing, set these settings:

### `qdocPreview.qtInstallDocs`

Every module's `.qdocconf` file includes Qt's global configuration, and the
macros are defined there. The extension needs the location of this
configuration. Set it to `<qt5.git repo>/qtbase/doc/`.

**Use your source tree, not an installed Qt.** An installed Qt contains the
macro set of its own release. The extension then reports problems that your
sources do not have.

### `qdocPreview.configVars`

CMake resolves some variables when it builds the documentation. The
`qdocPreview.configVars` setting lists the variables that a preview cannot
know, such as `QT_VERSION` and `BUILDDIR`. All of these variables are empty by
default, and the extension reports no problems about them. To see the real
value of a variable, set it. When you do not set `QT_VER` and
`QT_VERSION_TAG`, the extension derives them from `QT_VERSION`.

### `qdocPreview.roots`

This setting limits where the extension is active. The preview and the problem
checks work only for files under one of these folders. Each entry can be an
absolute path, a path relative to a workspace folder, or a glob. A folder
covers everything below it.

Example:

```jsonc
"qdocPreview.roots": [
    "C:/sources/qt5/**",                  // Windows
    "/Users/myusername/sources/qt5/**"    // macOS and Linux
]
```

When the setting is empty, QDocPreview is active in any workspace folder that
contains at least one `.qdocconf` file, and is inactive in all other folders.
When you set it, only the roots decide. A file under a root can be previewed
even if the workspace has no `.qdocconf` file.

## All settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `qdocPreview.roots` | `[]` | Folders where the extension is active. Empty means any folder with a `.qdocconf`. |
| `qdocPreview.qtInstallDocs` | `""` | Value for `$QT_INSTALL_DOCS`. |
| `qdocPreview.configVars` | the build's variables, all empty | Values for `.qdocconf` variables that the build supplies, such as `QT_VERSION`. |
| `qdocPreview.diagnostics.enabled` | `true` | Report problems at all. |
| `qdocPreview.diagnostics.rules` | `{}` | Level per rule: `off`, `hint`, `info`, `warning`, `error`. 29 rules; see the setting's description. |
| `qdocPreview.diagnostics.skipInternal` | `true` | Skip the checks that the QDoc build makes for `\internal` items and for members of an `\internal` class. The extension still reports markup problems. |
| `qdocPreview.diagnostics.suppressedByConfig` | `"downgrade"` | What to do with warnings the `.qdocconf` silences via `spurious`. |
| `qdocPreview.altText.display` | `"caption"` | How the preview shows image descriptions: `caption`, `hover`, or `hidden`. |
| `qdocPreview.showUnsupported` | `true` | Show placeholders for constructs the preview cannot resolve. |
| `qdocPreview.showTopicHeaders` | `true` | Generate a page header from topic commands such as `\class` and `\fn`. |
| `qdocPreview.includeInternal` | `true` | Render `\internal` blocks. QDoc hides them without `--showinternal`. |
| `qdocPreview.scrollSync` | `true` | The preview follows the cursor. |
| `qdocPreview.updateDelay` | `300` | Milliseconds of idle before re-rendering. |
| `qdocPreview.excludeGlobs` | `**/node_modules/**`, `**/.git/**`, `**/build*/**`, `**/_build/**` | Folders that the extension skips when it scans for `.qdocconf` files. |
| `qdocPreview.maxConfigFiles` | `4000` | Cap on `.qdocconf` files collected per scan. |

### Image descriptions

The `qdocPreview.altText.display` setting controls what a sighted reader sees.
The preview writes the `alt` attribute in every mode, because screen readers
use this attribute:

| Mode | Effect |
| --- | --- |
| `caption` | A visible line under the image. This is the default, so that a missing description is easy to see while you write. |
| `hover` | A tooltip only. |
| `hidden` | Nothing is visible. |

An image with no description shows a `no alt text` marker and produces a
warning. In QDoc, a module must turn on this check with
`reportmissingalttextforimages`, and most Qt modules do not set it. Alt text
is still required, so the extension reports the warning whether or not the
module sets this variable. To turn off the warning, set
`"missing-alt-text": "off"` in `qdocPreview.diagnostics.rules`.

The following image shows the default rendering of an image caption:

![A preview showing an image with its description rendered as a caption
underneath](images/image-descriptions.png)

## Commands

In the Command Palette, every command has the **QDocPreview:** prefix.

| Command | Purpose |
| --- | --- |
| Open Preview to the Side | Opens the preview beside the editor. The shortcut is `Cmd+K V` / `Ctrl+K V`. |
| Open Preview | Opens the preview in the current column. |
| Refresh Preview | Reads the configuration again and re-renders the preview. |
| Rescan `.qdocconf` Files | Rebuilds the cached index. |
| Show Configuration Used for This File | Shows which `.qdocconf` file the extension chose and what that file provided. |
| Lint All QDoc Comments in Folder | Fills the Problems panel for a whole checkout. The command reads only the files that the `.qdocconf` files declare. |

## Contributing

Bug reports and patches are welcome. [CONTRIBUTING.md](CONTRIBUTING.md)
explains the code layout, how to run the tests, and how to package the
extension. The extension has no dependencies and no build step. You need only
Node.js.

