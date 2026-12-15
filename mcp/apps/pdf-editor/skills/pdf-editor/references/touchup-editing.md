# Touch-up mode: annotate, sign and correct any PDF
Stay in Touch-up to rewrite text and add text, images, QR codes (barcode defaults to qrcode), barcodes, shapes and links. Use open_pdf_editor for arbitrary PDFs: marking up, signing, whiting out, redacting, form filling, watermarks, headers and footers, and page operations. Units are points, origin top-left of the displayed page (rotation is already applied).

## Workflow
1. Use the open docId; only for a new document call open_pdf_editor with the attached file (or no input for a blank page). It returns docId and version.
2. read_pdf {docId} returns per-page size, existing staged components (id, type, x, y, w, h, text) and the source text lines. Use query to find text, pages to narrow, mode "full" for everything. A scanned page has no text: run ocr_pdf first.
3. apply_pdf_edits {docId, baseVersion, ops}. Reuse the returned version.
4. snapshot_pdf {docId, page} to verify; export_pdf when the user wants the file.

```json
{"docId":"doc-1","baseVersion":1,"ops":[{"op":"rewrite_text","page":1,"query":"Invoice 1001","text":"Invoice 1002","fontFamily":"NotoSans"},{"op":"add_component","page":1,"type":"barcode","barcodeFormat":"qrcode","barcodeValue":"https://example.com","x":72,"y":180,"width":72,"height":72}]}
```

## Operations (copy only the lines you need into ops)
```jsonl
{"op":"rewrite_text","page":1,"query":"Invoice 1001","text":"Invoice 1002","fontFamily":"NotoSans"}
{"op":"add_component","page":1,"type":"barcode","barcodeFormat":"qrcode","barcodeValue":"https://example.com","x":72,"y":180,"width":72,"height":72}
{"op":"highlight_text","page":1,"query":"Total due","color":"#fff176"}
{"op":"redact_text","page":1,"query":"123-45-6789","all":true}
{"op":"link_text","page":1,"query":"our website","link":"https://example.com"}
{"op":"add_component","page":1,"type":"text","x":72,"y":120,"width":220,"text":"Approved","fontSize":14,"color":"#0b6b2e"}
{"op":"add_component","page":1,"type":"image","role":"signature","x":360,"y":660,"width":140,"height":50,"image":0}
{"op":"update_component","id":"c1","x":80,"text":"Approved ✓"}
{"op":"delete_component","id":"c1"}
{"op":"duplicate_component","id":"c1","dx":0,"dy":40}
{"op":"reorder_component","id":"c1","order":"front"}
{"op":"set_watermark","watermark":{"text":"DRAFT","opacity":0.15}}
{"op":"set_metadata","metadata":{"title":"Q4 report","author":"Finance team"}}
{"op":"set_metadata","clear":true}
{"op":"set_header_footer","headerFooter":{"footerCenter":"Confidential","pageNumbers":true}}
{"op":"set_form_values","values":{"full_name":"Ada Lovelace","newsletter":true}}
{"op":"set_flatten_forms","flatten":true}
{"op":"rotate_page","page":2,"by":90}
{"op":"crop_page","page":1,"cropBox":{"x":20,"y":20,"width":500,"height":700}}
{"op":"delete_page","page":3}
{"op":"move_page","page":3,"toPage":1}
{"op":"add_page","afterPage":1}
```

## Text-anchored edits (preferred over coordinates)
- rewrite_text finds the text with query (plain text; regex: true for patterns; occurrence picks the Nth match, all: true takes every match) and replaces it with text. Choose fontFamily for special characters; unsupported characters are rejected before covering the original.
- highlight_text, redact_text and link_text use the same query fields.
- A failed match tells you to check read_pdf for the exact text. Copy it from read_pdf rather than from memory.

## Hiding text: cover versus real redaction
- rewrite_text and add_component whiteout with coverFor are visual covers: the original text stays in the PDF file underneath. They keep the page sharp and vector.
- redact_text, or redact: true, burn the area in by rasterizing the page on export so the hidden text cannot be recovered. export_pdf reports rasterizedPages. Use real redaction for anything sensitive, and verify with snapshot_pdf.

## Components
- add_component types: text, image, rect, arrow (x2/y2 is the end), pen (points), barcode (barcodeFormat, barcodeValue), highlight, whiteout, stamp. role marks signature, stamp, highlight or whiteout.
- update_component, delete_component, duplicate_component and reorder_component target the id shown by read_pdf or returned by add_component.
- Signatures: attach a JPEG or PNG in images and add_component {type:"image", role:"signature", image:0}. Place it relative to the nearby label's coordinates from read_pdf.
- Fonts: fontFamily accepts Helvetica or a bundled font. Use lineHeight for line spacing. An unknown name is rejected and the error lists the supported fonts.

## Document settings
- Components support borderRadius and padding. Use blend: "multiply" when adding a highlight. headerFooter supports fontSize and color.
- set_watermark {watermark:{text,opacity,fontSize,color,angle}}, set_metadata, set_header_footer {headerFooter:{pageNumbers,startPage}}. Send clear: true to remove one.
- Forms: get_pdf_forms lists AcroForm fields; set_form_values {values:{field: text|true|false|null}}; set_flatten_forms {flatten:true} makes values permanent on export.
- Pages: rotate_page (by 90, -90, 180, 270), crop_page (cropBox in displayed pt, or clear: true), add_page, delete_page, move_page.

## Safety and verification
- baseVersion is required unless dryRun is true; on version_conflict re-read and retry with currentVersion.
- atomic is the default: one rejected op saves nothing and reports every op. dryRun: true (preview: true for a picture) validates without saving.
- Diagnostics report overflow, overlap, out_of_bounds and low_contrast. undo_pdf {docId, baseVersion, steps} restores an earlier version.
