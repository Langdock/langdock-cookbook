---
name: HTML Canvas Editor
description: Create or edit interactive HTML pages, reports, dashboards, guides and slide decks in the HTML Canvas Editor. Use for requests like “open this in the canvas”, “move this button”, “make this green”, “fix the spacing”, “add tabs or an FAQ”, or “update the selected heading” with open_slide_canvas and patch_canvas.
---

# Work on the same canvas

1. For a new document, call `open_slide_canvas` once. Pass attachments as `file`, not paths. Choose `free` for pages and `slide` only for 16:9 decks. For complex layouts or widgets, consult [Interactive HTML](references/interactive-html.md).
2. For edits, use the live deck ID, revision, active page, selection and landmarks. Always pass `deckId` explicitly; every change also needs `expectedRevision`. If `layoutState` is `"provisional"`, wait for live context `layoutState: "ready"` before targeting layer IDs (or use `update_canvas` for full-document replacement). Resolve “this” from the selection. Use `read_canvas` only for missing targets, exact text, stale state or style details. Do not reopen or replace a page to make a small change.
3. Batch related edits in one `patch_canvas` call. Match local styles, place relative to nearby elements, move composite controls together and keep inline formatting. Use `insert_section` / `replace_section` for full-width page bands. For complex multi-step refactors, send `dryRun: true` first (add `preview: true` for a picture), then resend without it. Consult [Editing recipes](references/editing-recipes.md) for operation examples and recovery.
4. Check final positions, overlaps, placements and warnings. Use `snapshot_canvas` to look at the result and its overflow, contrast and off-page checks. Correct collisions with a follow-up move at the returned revision, not another insertion. If a change made things worse, roll back with `undo_canvas`. On failure, use the returned candidates, field and example, and retry the corrected batch only after resolving ambiguity.
5. Summarize what changed in plain language. Never claim an edit succeeded without a successful result. Export a file only on request.
