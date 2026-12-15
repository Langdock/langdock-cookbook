# File operations
All file tools accept the attached PDF in `file` or an earlier docId (Design or Touch-up; unsaved edits are included). Attach nothing by path.

## Split, merge, compress
- split_pdf {file|docId, afterPage} cuts in two; {ranges:["1-3","4-"]} makes any number of parts. Each part comes back as a resource link and a new docId.
- merge_pdfs {files, docIds, title}: at least two inputs, in order. The result opens in Touch-up mode; call export_pdf for the file.
- compress_pdf {file|docId, level}: light, medium (default) or strong re-encodes images and drops unused data; text and vectors are untouched.

## OCR and scanned documents
- open_asset_editor on a scan falls back to Touch-up and reports recommendedNextTool: "ocr_pdf". read_pdf lists scannedPages.
- ocr_pdf {file|docId, pages, lang, dpi, force, autoRotate} adds an invisible searchable text layer and returns a new Touch-up docId. Large files are processed within a time budget; pagesNotProcessed lists what to re-run with pages. Then use read_pdf to extract text, or text-anchored edits.

## Forms
- get_pdf_forms {file|docId} lists AcroForm fields with name, type, value, options and readOnly.
- Fill them with apply_pdf_edits set_form_values; set_flatten_forms {flatten:true} makes the values permanent.

## Sharing safely
- Redact sensitive text with redact_text (real redaction), use set_metadata with clear: true to remove document details, add a watermark if needed, then export_pdf and check rasterizedPages and a snapshot_pdf of every affected page.
- For Design assets, export_asset {clean:true} omits the embedded editable source so the file is smaller and shareable.

## Export and previews
- export_pdf (either mode) and export_asset (Design) return a resource link; read it to attach the file. Export only on request.
- snapshot_pdf {docId, page, mode, region, blockNames or componentIds, overlay, dpi} renders a page, region or object as a size-capped picture. Use overlay "blocks" or "grid" to read coordinates.
- undo_pdf {docId, baseVersion, steps|targetVersion} rolls back either mode.
