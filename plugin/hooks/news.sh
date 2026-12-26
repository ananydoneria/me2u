#!/bin/sh
# Runs when a chat opens and when its user writes in it. It is told which in one word. There is only something to do in a chat that
# takes part in a group: me2u keeps an empty file with the id of each. Whatever goes wrong here must not hold up what the user wrote.
[ -f "${ME2U_HOME:-$HOME/.me2u}/groups/$CLAUDE_CODE_SESSION_ID" ] || exit 0
node --disable-warning=ExperimentalWarning "${CLAUDE_PLUGIN_ROOT}/src/news.js" "$@" 2>/dev/null
exit 0
