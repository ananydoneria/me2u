#!/bin/sh
# Runs when a chat opens. me2u needs Node.js 22.13 or newer. If this computer has none, tell Claude why me2u is missing.
node --version 2>/dev/null | grep -Eq '^v(22\.(1[3-9]|[2-9][0-9])|23\.([4-9]|1[0-9])|2[4-9]|[3-9][0-9])\.' ||
  echo "me2u is installed but cannot start: it needs Node.js 22.13 or newer. If the user mentions me2u or gives you a me2u link, tell them so and offer to install or update Node.js. Claude Code has to be restarted afterwards."
