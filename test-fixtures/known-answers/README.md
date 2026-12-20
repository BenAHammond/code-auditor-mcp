# Known answers

Files vendored, unmodified, from public projects at the commits named in
`specs/known-answers.json`: each `<id>/pre/` holds the files before a real
defect's fix and `<id>/fix/` the same files at the fix (absent when the fix
deleted the file). Only the files the answer needs are kept.

`scripts/verify-known-answers.mjs` (`pnpm run verify:known-answers`, part of
`verify:close`) audits each side and fails when an answer is lost.

Sources and licenses (full texts in `LICENSES/`):

- usememos/memos — MIT (`LICENSES/memos-MIT.txt`)
- owncast/owncast — MIT (`LICENSES/owncast-MIT.txt`)
- Kong/kong — Apache License 2.0 (`LICENSES/kong-Apache-2.0.txt`)
