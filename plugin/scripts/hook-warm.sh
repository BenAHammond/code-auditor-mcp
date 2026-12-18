#!/usr/bin/env bash
# code-auditor SessionStart hook — background-warm the pinned CLI install.
#
# The logic lives in hook.mjs (same directory); this wrapper keeps the path
# hooks.json and existing installs invoke. stdin (the hook event) passes through.
exec node "$(dirname "$0")/hook.mjs" warm "$@"
