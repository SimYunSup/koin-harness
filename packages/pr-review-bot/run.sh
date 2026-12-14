#!/bin/sh
set -eu
umask 077
export LOCALAPPDATA="$HOME/.local/share/pr-review-bot"
export PATH="$LOCALAPPDATA/bin:/usr/local/bin:/usr/bin:/bin"
export GH_PROMPT_DISABLED=1
[ -f "$LOCALAPPDATA/ready" ] || exit 0
exec /usr/bin/flock -n "$LOCALAPPDATA/watch.lock" "$LOCALAPPDATA/bin/pr-review-bot" watch
