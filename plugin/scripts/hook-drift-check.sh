#!/usr/bin/env bash
# code-auditor SessionStart hook — warn when installed plugin files drift from manifest.json.
#
# The logic lives in hook.mjs (same directory); this wrapper keeps the path
# hooks.json and existing installs invoke. stdin (the hook event) passes through.
exec node "$(dirname "$0")/hook.mjs" drift-check "$@"
