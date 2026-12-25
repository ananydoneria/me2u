#!/bin/sh
# Runs when a chat opens, after me2u's tools were used in it, and when a turn ends. It is told which in one word. src/wait.js
# ends at once unless this chat is waiting for something. On a computer without Node.js 22.13 or newer, this does nothing instead of failing in every chat.
node --version 2>/dev/null | grep -Eq '^v(22\.(1[3-9]|[2-9][0-9])|23\.([4-9]|1[0-9])|2[4-9]|[3-9][0-9])\.' || exit 0
exec node --disable-warning=ExperimentalWarning "${CLAUDE_PLUGIN_ROOT}/src/wait.js" "$@"
