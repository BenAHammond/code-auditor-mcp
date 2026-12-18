// @generated — do not edit. Written by `scripts/write-hook-log-path.mjs`.
//
// Single source of truth for the hook-log path, shared by the TS reader
// (src/hookLog.ts) and the hook writer (plugin/scripts/hook.mjs via
// plugin/scripts/hook-log-path.mjs). Regenerate with `npm run build:hooklog`.
/** The hook log's directory, relative to the XDG cache home. */
export const HOOK_LOG_DIR_TAIL = 'code-auditor/logs' as const;
/** The hook log's file name inside that directory. */
export const HOOK_LOG_FILE = 'hook.log' as const;
