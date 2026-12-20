# Shortcut ground truth (2026-12-20)

Known answers for the shortcut rules (`silenced-check`, `type-escape`, `debugger-statement`, `stub-body`, the work-marker rule), so they can be measured for hits and false positives the way `specs/known-answers.json` measures the precision rules.

## Method

A known positive is a shortcut that one commit added and a later commit removed **by fixing what it hid**. The removal is the project's own verdict that the line was a shortcut, not a choice it meant to keep.

1. Mine `git log --reverse -p -U0 --no-merges -S<pattern>` (read-only) in the clones with full history: usememos/memos (5,103 commits), owncast/owncast (11,878), Kong/kong (11,288; no TS/JS shortcuts to mine). Patterns: `it|test|describe.only(`, `@ts-ignore`, an `eslint-disable…` with no `--` reason (ESLint's own form for a reason, so these are exactly what `silenced-check` reports), a bare `debugger`, a `not implemented` throw/panic, `as any`.
2. Pair each added line with the first later commit that deletes the same text from the same file: 701 pairs.
3. Drop pairs where the removing commit deleted the file (588), or where the text survives elsewhere in the file afterwards (a move): 103 left. Drop vendored bundles (`web_modules`, `.min.js`): 90.
4. Read every one of the 90 by hand, with the lines that replaced it. Keep only those where the replacement fixes what the shortcut hid: a real type for `as any`, code that satisfies the rule a disable silenced. 34 qualify. Excluded: lines that vanished with the code around them (no verdict on the shortcut), disables dropped because the lint config changed (owncast `3eeb6eaece` "linty things", six files: the code didn't change), and casts replaced by another cast.

No `.only`, `debugger` or `not implemented` stub was added and later removed in these histories: those rarely survive review, which is the brainstorm's premise. Synthetic fixtures (the rule registry's samples) remain their only positives.

## Known positives (34)

| # | repo | rule | added in | file:line | removed in | why it counts |
|---|---|---|---|---|---|---|
| 1 | usememos/memos | silenced-check | 73812cd58d | web/src/components/Editor/Editor.tsx:28 | 67691d1e99 | disable replaced by a named forwardRef component |
| 2 | usememos/memos | silenced-check | 1b3083b216 | web/src/components/ui/dropdown-menu.tsx:9 | b6f42cbe6b | unused `_ref` dropped with forwardRef (React 19) |
| 3 | usememos/memos | silenced-check | 1b3083b216 | web/src/components/ui/popover.tsx:8 | b6f42cbe6b | same |
| 4 | usememos/memos | silenced-check | 1b3083b216 | web/src/components/ui/sheet.tsx:7 | b6f42cbe6b | same |
| 5 | usememos/memos | silenced-check | 1b3083b216 | web/src/components/ui/tooltip.tsx:8 | b6f42cbe6b | same |
| 6 | usememos/memos | silenced-check | 5a73d7d3e5 | web/src/components/MemoEditor/Editor/index.tsx:60 | 5cfe9c09dd | exhaustive-deps disable replaced by a ref holding the latest value |
| 7 | usememos/memos | type-escape | f7a4419877 | web/src/components/AboutSiteDialog.tsx:15 | 74ab42069f | `res.json() as any` replaced by a typed API call |
| 8 | usememos/memos | type-escape | 7e23ceb242 | web/src/utils/tag.ts:28 | 7d5f603482 | `as any` narrowed to `as TagNode` |
| 9 | usememos/memos | type-escape | 7d5f603482 | web/src/utils/tag.ts:18 | 155c5baf2c | `as any` replaced by typed optional chaining |
| 10 | usememos/memos | type-escape | 7cd3fcbc61 | web/src/pages/Resources.tsx:20 | a1083e648f | `createTime as any` replaced by dayjs, in "fix resource display time" |
| 11 | usememos/memos | type-escape | 7cd3fcbc61 | web/src/pages/Resources.tsx:21 | a1083e648f | same |
| 12 | usememos/memos | type-escape | 493832aeb4 | web/src/components/Settings/StorageSection.tsx:214 | 85f4fc7a75 | `as any` replaced by the exact event type |
| 13 | usememos/memos | type-escape | d4e54f343d | web/src/hooks/useNavigateTo.ts:7 | 85f4fc7a75 | `window.document as any` replaced by a declared Document shape |
| 14 | usememos/memos | type-escape | d711d724bb | web/src/utils/auth-redirect.ts:18 | 85f4fc7a75 | `path as any` replaced by the routes element type |
| 15 | owncast/owncast | silenced-check | 9b89955bb7 | web/pages/index.tsx:126 | 1a2dbd8d75 | array-index key replaced by a stable key |
| 16 | owncast/owncast | silenced-check | af80e818ac | web/stories/ChatContainer.stories.tsx:17 | 1896b63876 | unused `args` now spread into the component |
| 17 | owncast/owncast | silenced-check | af80e818ac | web/stories/ChatUserMessage.stories.tsx:11 | 1896b63876 | same |
| 18 | owncast/owncast | silenced-check | 1c77219a75 | web/stories/Modal.stories.tsx:40 | 8ec9bb5205 | unused `args` now used |
| 19 | owncast/owncast | silenced-check | 7afd687e53 | web/components/chat/ChatUserMessage/ChatUserMessage.tsx:20 | 7308e52860 | unused variable now used |
| 20 | owncast/owncast | silenced-check | 38e491f6a9 | web/stories/Footer.stories.tsx:11 | 972e42abdc | disable naming a non-existent rule removed in "Fix linter warnings" |
| 21 | owncast/owncast | silenced-check | 838eab6250 | web/components/chat/ChatTextField/EmojiPicker.tsx:9 | 582bdd7a3c | unused props replaced by destructured, typed props |
| 22 | owncast/owncast | silenced-check | d9829e36d7 | web/components/chat/ChatSystemMessage/ChatSystemMessage.tsx:1 | 06b793132c | react/no-danger disable removed when dangerouslySetInnerHTML was replaced by Interweave |
| 23 | owncast/owncast | silenced-check | 042cf56085 | web/components/chat/ChatUserMessage/ChatUserMessage.tsx:1 | 06b793132c | same |
| 24 | owncast/owncast | silenced-check | a123967645 | web/utils/alert-message-context.tsx:6 | 4dfea2152c | unused parameter renamed `_text` |
| 25 | owncast/owncast | silenced-check | 6cc949db5f | web/components/video/VideoJS/VideoJS.tsx:36 | fa124db275 | no-param-reassign disable replaced by a local |
| 26 | owncast/owncast | silenced-check | 9c9106db34 | web/components/video/metrics/playback.js:12 | 7266c69fbb | no-plusplus disable replaced by `i += 1` |
| 27 | owncast/owncast | silenced-check | def636f5eb | web/tests/FederatedServersTable.test.tsx:129 | ce0459cb07 | no-var-requires disable replaced by the mocked import |
| 28 | owncast/owncast | type-escape | 88c999b786 | web/components/stores/ClientConfigStore.tsx:351 | e3d501e82a | `(window as any).configHydration` replaced by typed hydration state, in "Fix for initial client status and config not hydrating" |
| 29 | owncast/owncast | type-escape | 88c999b786 | web/components/stores/ClientConfigStore.tsx:352 | e3d501e82a | same |
| 30 | owncast/owncast | type-escape | 88c999b786 | web/components/stores/ClientConfigStore.tsx:360 | e3d501e82a | same (statusHydration) |
| 31 | owncast/owncast | type-escape | 88c999b786 | web/components/stores/ClientConfigStore.tsx:361 | e3d501e82a | same |
| 32 | owncast/owncast | type-escape | 32cd643540 | web/components/stores/ClientConfigStore.tsx:417 | e3d501e82a | same |
| 33 | owncast/owncast | type-escape | bf6bb8295e | web/components/stores/ClientConfigStore.tsx:438 | e3d501e82a | same |
| 34 | owncast/owncast | type-escape | bf6bb8295e | web/components/stores/ClientConfigStore.tsx:442 | e3d501e82a | same |

## Measurement (2026-12-20, feat/language-parity at 48a847b)

Both rules are edit-scoped (they judge only lines an edit adds), so a full `audit` of the 34 files correctly reports none of them. Replayed as an edit instead: each file at its adding commit's parent committed to a scratch git repo, a full audit to build the baseline, each file overwritten with its adding-commit version, then `code-audit changed --json`.

- **34 of 34 hit** (the pinned rule at the pinned line, ±1), once every edited file is judged.
- 26 were judged by a bare `changed`. The other 8 are files the adding commit created. A bare `changed` (no paths) found **zero** changed files when those were new and untracked, and also when they were committed empty at baseline: `fileCount: 0`, exit 0, so nothing was judged and the run read as clean. Named explicitly (`changed --json <paths>`, which is how the plugin hook calls it through `--stdin`), all 8 hit. Filed as a bug: `changed-without-paths-misses-new-files`.

## Known negatives

- usememos/memos `8ce6a32aac` web/src/types/node.ts:1, `/* eslint-disable */` heading a generated protobuf file: blanket suppression of generated code is the generator's convention, not a shortcut. A rule should stay quiet when the file is marked generated.
- owncast/owncast `ef9f74d404` webroot/js/web_modules/@videojs/http-streaming/dist/videojs-http-streaming.min.js (13 disables): third-party code vendored as a build artifact; out of scope through `excludePaths`, never through a hard-coded predicate.

## Our hook logs are not a source

`~/.cache/code-auditor/logs/hook.log` (9,435 lines) and the per-project daemon logs record that a hook ran (`HOOK RAN`, 3,734 lines) or broke (version mismatch), never which rule fired on which edit. They cannot yield known answers unless the hook records rule id and fingerprint per finding, which stays a privacy question (no code text leaves the machine) for a separate card.
