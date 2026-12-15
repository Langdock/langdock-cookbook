---
name: PDF Editor
description: Edit, annotate, sign, redact, fill, OCR, split, merge and compress PDFs in the PDF Editor. Use for requests like "change the price on page 2", "highlight the total", "sign this", "fill in this form", "black out the account number", "make this scan searchable" or "merge these files" with open_asset_editor, open_pdf_editor and apply_asset_edits / apply_pdf_edits.
---

# Edit PDFs in the shared editor

Always edit the open document using the editor context docId and mode; pass that id as viewerDocId. Never create, re-upload or import another copy unless explicitly requested. Stay in Touch-up for rewriting text, adding text, images, QR codes and barcodes. Only on an explicit switch request, wait for saves then use open_asset_editor {docId, convert:true}.

1. For a new document choose the mode. Generated documents whose text and tables should stay editable use `open_asset_editor` (Design, mm). Everything else (annotating, signing, redacting, forms, watermarks, page operations, scans) uses `open_pdf_editor` (Touch-up, pt). Pass attachments as `file`; never read the PDF first. See [Design editing](references/design-editing.md) and [Touch-up editing](references/touchup-editing.md).
2. Inspect before editing with `get_asset` (Design) or `read_pdf` (Touch-up), or the `pdf://doc/{docId}/outline` resource. Use exact block names, component ids and text from the result.
3. Batch related edits in one `apply_asset_edits` / `apply_pdf_edits` call with `baseVersion` = current version. Batches are atomic. Rehearse larger changes with `dryRun: true` (add `preview: true` for a picture). On `version_conflict`, re-read and retry with the current version.
4. Prefer text-anchored ops (`rewrite_text`, `highlight_text`, `redact_text`, `link_text`) and relative `place` over guessed coordinates. Use `redact_text` for anything sensitive: `whiteout` covers are only visual.
5. Verify visual edits yourself; never ask the user to check for a block or offer export_pdf just to view changes. Verify with `snapshot_pdf` and the returned diagnostics (overflow, overlap, out_of_bounds, low_contrast). Roll back with `undo_pdf`. Fix unknown-field errors using the returned suggestion.
6. Use the file tools for the rest: `split_pdf`, `merge_pdfs`, `compress_pdf`, `ocr_pdf`, `get_pdf_forms`. See [File operations](references/file-operations.md). Export (`export_pdf` / `export_asset`) only when the user asks for the file, and read the returned resource link to attach it.
7. Summarize what changed in plain language. Never claim an edit succeeded without a successful result.
