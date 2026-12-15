import { FONT_OPTIONS } from "./fonts.ts";
import type { PatchOp } from "./patch.ts";

export const PROVISIONAL_LAYOUT_GUIDANCE = 'If layoutState is "provisional", wait for live context layoutState: "ready" before targeting layer IDs (or use update_canvas for full-document replacement).';

export const SERVER_INSTRUCTIONS = `Start a new canvas with open_slide_canvas: mode "free" for pages, reports and dashboards; mode "slide" only for 16:9 decks. Never resend full HTML for incremental edits.
Always pass an explicit deckId, and expectedRevision=revision on every change; there is no latest-canvas fallback. A provisional layoutState means the browser is still measuring; only use layer IDs after it publishes ready context.
Batch related edits into one patch_canvas call. Prefer place (right_of, left_of, below, above, inside_top, inside_bottom) over guessed coordinates; matchStyleFrom a local peer. Keep <br>/<strong> with preserveFormatting: true. Scope find_replace by componentIds, groupId, region or expectedMatches.
Use insert_html_block with place for cards, SVGs, tables or widgets (<a href>, #anchor, <details>, data-tab-group, <input>) and insert_section or replace_section for full-width bands. Never emit <script> or inline JS handlers.
Rehearse big restructures with dryRun: true; preview: true also returns an image. Check elements, overlaps, placements and warnings; resolve collisions. Look at renders with snapshot_canvas; roll back with undo_canvas.
On demand: canvas://guide/editing, canvas://guide/html-authoring or live canvas://deck/{deckId}/outline. Without resources, use get_canvas_guide.`;

// The same examples power the playbook and per-operation validation feedback.
export const OP_EXAMPLES = [
  { op: "update_element", id: "title", text: "Get started\nwith your team", preserveFormatting: true },
  { op: "move_element", id: "cta", dx: 16 },
  { op: "add_element", kind: "button", text: "Read the guide ↗", href: "https://example.com/guide", matchStyleFrom: "cta",
    place: { relativeTo: "cta", position: "right_of", align: "center", gap: 12 } },
  { op: "find_replace", componentIds: ["title"], find: "Basic", replace: "Plus", expectedMatches: 1 },
  { op: "bulk_update", where: { groupId: "labels", types: ["text"] }, set: { color: "#163b61" } },
  { op: "align_elements", ids: ["a", "b"], alignment: "top" },
  { op: "distribute_elements", ids: ["a", "b", "c"], axis: "horizontal", gap: 20 },
  { op: "insert_html_block", width: 560, html: "<details><summary>Why?</summary><p>Save time.</p></details>",
    place: { relativeTo: "intro", position: "below", autoShiftBelow: true } },
  { op: "insert_section", below: "hero", html: "<section style=\"padding:32px\"><h2>Pricing</h2><p>Simple plans for every team.</p></section>" },
  { op: "replace_section", groupId: "features", html: "<section style=\"padding:32px\"><h2>Features</h2><p>Everything in one place.</p></section>" },
  { op: "shift_region", fromY: 420, xRange: [32, 600], dy: 80 },
  { op: "duplicate_elements", ids: ["a"], dx: 240, dy: 0 },
  { op: "reorder_elements", ids: ["a"], action: "bring_to_front" },
  { op: "group_elements", ids: ["a", "b"], groupId: "pair" },
  { op: "ungroup_elements", groupId: "pair" },
  { op: "delete_elements", ids: ["old-note"] },
  { op: "update_table", id: "grp-table-plans", action: "set_cell", row: 1, col: 1, value: "€12" },
  { op: "update_table", id: "grp-table-plans", action: "set_cells", cells: [{ row: 1, col: 1, value: "€14" }] },
  { op: "update_table", id: "grp-table-plans", action: "add_row", values: ["Pro", "€20"] },
  { op: "update_table", id: "grp-table-plans", action: "remove_row", index: 2 },
  { op: "update_table", id: "grp-table-plans", action: "add_col", values: ["Seats", "3"] },
  { op: "update_table", id: "grp-table-plans", action: "remove_col", index: 2 },
  { op: "update_slide", slideIndex: 1, name: "Overview", background: "#f8fafc" },
  { op: "add_slide", name: "Next steps" },
  { op: "duplicate_slide", slideIndex: 0, index: 1 },
  { op: "reorder_slides", order: [1, 0, 2] },
  { op: "delete_slide", slideIndex: 2 },
  { op: "update_deck", title: "Quarterly review", mode: "slide" },
] satisfies PatchOp[];

const fence = (lang: string, text: string) => `\`\`\`${lang}\n${text}\n\`\`\``;
export const EDITING_GUIDE_MD = `# Edit an existing canvas
Use live IDs, not these placeholders. Send related edits in one patch_canvas request. Example:
${fence("json", JSON.stringify({ deckId: "deck-12345", expectedRevision: 4, ops: [OP_EXAMPLES[0], OP_EXAMPLES[2]] }))}

For missing targets use read_canvas with deckId and query, role, nearComponentId or componentIds (full copy). Follow nextOffset. Prefer the active slideIndex; indices start at zero. Without slideIndex text searches can span pages.

## Independent operations — copy only the lines you need into ops
${fence("jsonl", OP_EXAMPLES.map(op => JSON.stringify(op)).join("\n"))}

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
Always send deckId and expectedRevision; missing_deck_id, unknown_deck and missing_expected_revision errors name the field to add. ${PROVISIONAL_LAYOUT_GUIDANCE} An error rolls back the whole batch. On revision_conflict reconcile the latest target before resending with currentRevision as expectedRevision. On TargetError choose a candidate by label and bounds; replace the mistaken ID, or narrow the selector. For a count mismatch use matches to scope componentIds; only use all:true if every occurrence is intended, removing stale count limits. For invalid input adapt the returned example.
After success check elements and overlaps. A warning is not a rollback: move the offending element to suggestedPosition or another clear slot using the returned revision. Never repeat a successful insertion.`;

export const WIDGETS = {
  "Tabs": `<div role="tablist" data-tab-group="plans" style="display:flex;gap:12px;margin-bottom:12px">
  <button role="tab" data-tab-target="basic" aria-selected="true">Basic</button>
  <button role="tab" data-tab-target="plus" aria-selected="false">Plus</button>
</div>
<div role="tabpanel" id="basic">One seat</div>
<div role="tabpanel" id="plus" hidden>Five seats</div>`,
  "FAQ": `<details style="padding:16px;background:#eef4ff;border-radius:12px">
  <summary>Can I change plans?</summary><p>Yes, at the start of each month.</p>
</details>`,
  "Call to action and copy": `<div style="display:flex;align-items:center;gap:16px">
  <a href="https://example.org/" style="background:#17395c;color:white;padding:12px 20px;border-radius:10px">View plans ↗</a>
  <button data-copy="WELCOME">Copy offer code</button><a href="#terms">Terms</a>
</div><p id="terms">New customers only.</p>`,
  "Pricing cards": `<section style="display:grid;grid-template-columns:1fr 1fr;gap:16px">
  <article style="padding:20px;background:#f0f5ff;border-radius:14px"><strong>Basic</strong><p>€9 per month</p></article>
  <article style="padding:20px;background:#effbf3;border-radius:14px"><strong>Plus</strong><p>€24 per month</p></article>
</section>`,
  "Local form": `<form style="display:grid;gap:12px;padding:20px;background:#f4f6fa">
  <label for="team">Team</label><input style="padding:10px" id="team" placeholder="Team name">
  <label for="plan">Plan</label><select style="padding:10px" id="plan"><option>Basic</option><option>Plus</option></select>
</form>`,
  "Editable table": `<table style="width:100%;border-collapse:collapse">
  <tr style="background:#eef4ff"><th style="padding:12px">Plan</th><th>Seats</th></tr>
  <tr><td style="padding:12px">Plus</td><td>5</td></tr>
</table>`,
};

export const INTERACTIVE_WIDGETS_GUIDE_MD = `# Script-free widgets
Use one fragment as insert_html_block.html with width and place. Give each instance unique group and destination IDs. Match each tab target to a panel ID; select one tab and hide the others' panels. Use Preview to try the interactions. Fields are local, not a submission service. Replace example prices and links with confirmed values.

${Object.entries(WIDGETS).map(([title, html]) => `## ${title}\n${fence("html", html)}`).join("\n\n")}`;

export const HTML_AUTHORING_GUIDE_MD = `# Author editable pages
- For a new page pass a complete document to open_slide_canvas (mode free); for a 16:9 deck use mode slide and one section with class="slide" per slide. For additions send just the fragment to insert_html_block. Supply width, anchor it with place, and let the compiler measure height. Start in normal flow; do not bake page offsets into the fragment.
- Use a clear heading, short labels in everyday language, high contrast, generous margins and consistent 8/16/24 spacing. Prefer simple grid or flex layouts with explicit gaps. Leave room for wrapping. Avoid clipped fixed heights, sticky navigation and overlapping absolute layers.
- Match the document's fonts. Curated open-source families: ${FONT_OPTIONS.filter(f => f.googleSpec).map(f => f.family).join(", ")}. Use one body family with a fallback, 16px/1.5 body and 32px/1.2 headings as starting points. Specify the weights you need.
- Draw icons inline, with explicit size and viewBox, e.g. <svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 8h12M9 3l5 5-5 5" fill="none" stroke="currentColor"/></svg>. Pair with a text label. Avoid remote sprites, scripts, inline handlers or embedded apps. Use safe links (https, http, mailto, tel, #anchor).

${INTERACTIVE_WIDGETS_GUIDE_MD}`;

export const GUIDES = {
  editing: EDITING_GUIDE_MD,
  "html-authoring": HTML_AUTHORING_GUIDE_MD,
  "interactive-widgets": INTERACTIVE_WIDGETS_GUIDE_MD,
};
