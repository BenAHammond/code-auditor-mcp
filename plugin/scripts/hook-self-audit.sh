#!/usr/bin/env bash
# code-auditor PostToolUse hook — self-audit an edit to src/analyzers/ or src/languages/.
#
# The logic lives in hook.mjs (same directory); this wrapper keeps the path
# hooks.json and existing installs invoke. stdin (the hook event) passes through.
exec node "$(dirname "$0")/hook.mjs" self-audit "$@"
