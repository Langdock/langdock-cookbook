# Edit an existing canvas
Use live IDs, not these placeholders. Send related edits in one patch_canvas request. Example:
```json
{"deckId":"deck-12345","expectedRevision":4,"ops":[{"op":"update_element","id":"title","text":"Get started\nwith your team","preserveFormatting":true},{"op":"add_element","kind":"button","text":"Read the guide ↗","href":"https://example.com/guide","matchStyleFrom":"cta","place":{"relativeTo":"cta","position":"right_of","align":"center","gap":12}}]}
```

For missing targets use read_canvas with deckId and query, role, nearComponentId or componentIds (full copy). Follow nextOffset. Prefer the active slideIndex; indices start at zero. Without slideIndex text searches can span pages.

## Independent operations — copy only the lines you need into ops
```jsonl
{"op":"update_element","id":"title","text":"Get started\nwith your team","preserveFormatting":true}
{"op":"move_element","id":"cta","dx":16}
{"op":"add_element","kind":"button","text":"Read the guide ↗","href":"https://example.com/guide","matchStyleFrom":"cta","place":{"relativeTo":"cta","position":"right_of","align":"center","gap":12}}
{"op":"find_replace","componentIds":["title"],"find":"Basic","replace":"Plus","expectedMatches":1}
{"op":"bulk_update","where":{"groupId":"labels","types":["text"]},"set":{"color":"#163b61"}}
{"op":"align_elements","ids":["a","b"],"alignment":"top"}
{"op":"distribute_elements","ids":["a","b","c"],"axis":"horizontal","gap":20}
{"op":"insert_html_block","width":560,"html":"<details><summary>Why?</summary><p>Save time.</p></details>","place":{"relativeTo":"intro","position":"below","autoShiftBelow":true}}
{"op":"insert_section","below":"hero","html":"<section style=\"padding:32px\"><h2>Pricing</h2><p>Simple plans for every team.</p></section>"}
{"op":"replace_section","groupId":"features","html":"<section style=\"padding:32px\"><h2>Features</h2><p>Everything in one place.</p></section>"}
{"op":"shift_region","fromY":420,"xRange":[32,600],"dy":80}
{"op":"duplicate_elements","ids":["a"],"dx":240,"dy":0}
{"op":"reorder_elements","ids":["a"],"action":"bring_to_front"}
{"op":"group_elements","ids":["a","b"],"groupId":"pair"}
{"op":"ungroup_elements","groupId":"pair"}
{"op":"delete_elements","ids":["old-note"]}
{"op":"update_table","id":"grp-table-plans","action":"set_cell","row":1,"col":1,"value":"€12"}
{"op":"update_table","id":"grp-table-plans","action":"set_cells","cells":[{"row":1,"col":1,"value":"€14"}]}
{"op":"update_table","id":"grp-table-plans","action":"add_row","values":["Pro","€20"]}
{"op":"update_table","id":"grp-table-plans","action":"remove_row","index":2}
{"op":"update_table","id":"grp-table-plans","action":"add_col","values":["Seats","3"]}
{"op":"update_table","id":"grp-table-plans","action":"remove_col","index":2}
{"op":"update_slide","slideIndex":1,"name":"Overview","background":"#f8fafc"}
{"op":"add_slide","name":"Next steps"}
{"op":"duplicate_slide","slideIndex":0,"index":1}
{"op":"reorder_slides","order":[1,0,2]}
{"op":"delete_slide","slideIndex":2}
{"op":"update_deck","title":"Quarterly review","mode":"slide"}
```

- Use move_element on one member, or specify groupId instead of id. Use x/y for known absolute positions, dx/dy for nudges. Resize with update_element and set: {"w":180,"h":44}.
- Keep line breaks and emphasis with preserveFormatting, or change just a phrase with {"op":"update_element","id":"title","replaceText":{"find":"Pro","replace":"Plus"}}.
- Match a nearby button with matchStyleFrom. Anchor place.relativeTo to a layer or group ID. Pick right_of, left_of, below, above, inside_top or inside_bottom; align start, center or end. For a new section use below with autoShiftBelow. Do not shift twice.
- Scope find_replace to componentIds, groupId or region {"x":0,"y":0,"width":500,"height":200}; read_canvas instead uses minX/maxX/minY/maxY. expectedMatches counts occurrences, not layers. Hidden text is excluded by default.
- For tables use the group ID or one member ID. Include headers in row numbering; supply one value per column for a new row and vice versa. reorder_slides must include every current index exactly once.

- Page bands: insert_section adds a full-width band below or above a section, group or layer id (or at y) and pushes later content down; replace_section swaps the band given by groupId, componentIds or yStart/yEnd and reflows what follows. Both use the page's fonts, colours and theme variables.
- Try first: dryRun: true runs the whole batch and reports elements, overlaps, placements and warnings without saving (expectedRevision optional); add preview: true for a picture of the result. Resend without dryRun to apply.
- Look: snapshot_canvas {"deckId":"…","slideIndex":0} returns a picture plus overflows, lowContrast and outOfBounds; use mode "component" with componentId, or mode "region" with region {x,y,width,height}, for close-ups.
- Undo: undo_canvas {"deckId":"…","expectedRevision":7} restores revision 6 as new revision 8 (targetRevision picks another); the editor updates live.

## Recovery
Always send deckId and expectedRevision; missing_deck_id, unknown_deck and missing_expected_revision errors name the field to add. If layoutState is "provisional", wait for live context layoutState: "ready" before targeting layer IDs (or use update_canvas for full-document replacement). An error rolls back the whole batch. On revision_conflict reconcile the latest target before resending with currentRevision as expectedRevision. On TargetError choose a candidate by label and bounds; replace the mistaken ID, or narrow the selector. For a count mismatch use matches to scope componentIds; only use all:true if every occurrence is intended, removing stale count limits. For invalid input adapt the returned example.
After success check elements and overlaps. A warning is not a rollback: move the offending element to suggestedPosition or another clear slot using the returned revision. Never repeat a successful insertion.
