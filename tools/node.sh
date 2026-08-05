#!/bin/sh
# Runs a script on whatever Node is available.
#
#   tools/node.sh test/run-tests.js
#
# There is no `node` on every machine this is developed on, but VS Code ships one.
# Its binary has been called both `Electron` and `Code` across versions — an update
# mid-session renamed it and broke every command line that spelled it out — so look
# for either, and prefer a real `node` when there is one.
#
# NODE=/path/to/node overrides the search.

set -e

if [ -n "$NODE" ]; then
    exec env ELECTRON_RUN_AS_NODE=1 "$NODE" "$@"
fi

if command -v node >/dev/null 2>&1; then
    exec node "$@"
fi

for candidate in \
    "/Applications/Visual Studio Code.app/Contents/MacOS/Code" \
    "/Applications/Visual Studio Code.app/Contents/MacOS/Electron" \
    "/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders" \
    "$HOME/Applications/Visual Studio Code.app/Contents/MacOS/Code"
do
    if [ -x "$candidate" ]; then
        exec env ELECTRON_RUN_AS_NODE=1 "$candidate" "$@"
    fi
done

echo "tools/node.sh: found no node. Install Node, or set NODE to a binary." >&2
exit 127
