# Design mode: edit generated PDFs by block
Use open_asset_editor when the PDF was generated from data or templates and its text, tables and images should stay editable. Units are millimetres, origin top-left; font sizes are points.

## Workflow
1. Keep the open docId. Switch from Touch-up only on explicit request with open_asset_editor {docId, convert:true}. For a new document use open_asset_editor with the attached file, once. It returns docId and version.
2. get_asset {docId} lists blocks (check shown/total/omitted per page): name, type, x, y, width, height, text, font, colour. Dense pages stay in outline even with pages. Use detail: "full", blockNames or query for detail. includeFonts lists usable fonts.
3. apply_asset_edits {docId, baseVersion, ops}. The result returns the new version, touchedBlocks, per-op results, geometry, diagnostics and verify hints. Reuse the new version for the next call.
4. snapshot_pdf {docId, page} to look at the page, then export_asset (or export_pdf) only when the user wants the file.

```json
{"docId":"asset-1","baseVersion":3,"ops":[{"op":"set_text","block":"p1-t1","text":"Quarterly report","autoFit":"expand_height"},{"op":"move","block":"p1-t2","place":{"relativeTo":"p1-t1","position":"below","gapMm":4}}]}
```

## Operations (copy only the lines you need into ops)
```jsonl
{"op":"replace_text","find":"2024","replace":"2025","all":true,"autoFit":"shrink_font"}
{"op":"set_text","block":"p1-t1","text":"Quarterly report","autoFit":"expand_height"}
{"op":"set_style","block":"p1-t2","style":{"fontSize":12,"fontColor":"#1a1a1a","alignment":"left"}}
{"op":"set_link","block":"p1-t3","link":"https://example.com/pricing"}
{"op":"set_image","block":"p1-img1","image":0}
{"op":"move","block":"p1-t2","place":{"relativeTo":"p1-t1","position":"below","gapMm":4}}
{"op":"resize","block":"p1-rect1","width":80,"height":20}
{"op":"add_block","page":1,"type":"text","width":90,"height":10,"text":"Valid until 31 March","style":{"fontSize":10},"place":{"relativeTo":"p1-t2","position":"below","gapMm":3}}
{"op":"add_block","page":1,"type":"table","x":20,"y":120,"width":170,"height":40,"table":{"head":["Plan","Price"],"body":[["Basic","€9"],["Plus","€24"]]}}
{"op":"delete_block","block":"p1-t9"}
{"op":"update_table_cell","block":"p1-table1","row":2,"column":2,"value":"€26"}
{"op":"add_table_row","block":"p1-table1","values":["Pro","€49"]}
{"op":"delete_table_row","block":"p1-table1","row":1}
{"op":"set_table","block":"p1-table1","table":{"headStyles":{"backgroundColor":"#e8eef7","fontColor":"#10243f"}}}
{"op":"duplicate_block","block":"p1-t2","name":"p1-t2-note","dx":0,"dy":12}
{"op":"add_page","afterPage":1,"width":210,"height":297}
{"op":"duplicate_page","page":1}
{"op":"delete_page","page":3}
{"op":"move_page","page":3,"toPage":1}
{"op":"align","blocks":["p1-t2","p1-t3"],"alignment":"left"}
{"op":"distribute","blocks":["p1-t2","p1-t3","p1-t4"],"axis":"vertical"}
{"op":"reorder_block","block":"p1-rect1","order":"back"}
```

## Rules that avoid retries
- Targets are block names exactly as listed by get_asset. A failed op names the valid choices.
- Prefer replace_text for wording changes across blocks; scope it with block or page. Use all: true only when every match is intended.
- Prefer relative place on move and add_block (below, above, left_of, right_of with gapMm) over computed coordinates. Use dx/dy for nudges and x/y for absolute positions.
- Text that must stay inside its box: autoFit "shrink_font" or "expand_height" on set_text, replace_text and add_block. Check diagnostics for overflow.
- Styles: colours are #rrggbb or #rgb, fontName is a registered font (a close name is resolved; get_asset with includeFonts lists them). Put look fields (including rotate in degrees and characterSpacing in pt) in style, e.g. {"style":{"fontSize":12,"alignment":"center"}}. Table styling goes in table.headStyles / bodyStyles.
- Tables: row numbers are 1-based body rows (header excluded). add_table_row needs one value per column.
- Barcodes and QR codes take their payload as text. Checkbox and radioGroup use "true" or "false". Date and time use format, e.g. yyyy/MM/dd.
- Images: attach JPEG or PNG in images and refer to them by 0-based index in set_image or add_block (type image).
- Links must be http, https or mailto; an empty string removes the link.
- A block may overlap a page edge but cannot be completely off the page.
- For table.headStyles and table.bodyStyles use only alignment, fontSize, fontColor and backgroundColor. bodyStyles also supports alternateBackgroundColor.

## Safety and verification
- baseVersion is required unless dryRun is true. version_conflict returns currentVersion: call get_asset, reconcile with what the user changed, retry.
- atomic defaults to true: one rejected op saves nothing and reports every op's result. Set atomic: false only when partial application is acceptable.
- dryRun: true validates and reports geometry and diagnostics without saving; add preview: true (and previewPage) for a picture.
- Diagnostics: overflow, overlap, out_of_bounds, low_contrast (WCAG 2.1 AA: 4.5:1 text, 3:1 large text). A warning is not a rollback: fix it with a follow-up edit.
- undo_pdf {docId, baseVersion, steps} restores an earlier version as a new version (up to 20 are kept).
