# Author editable pages
- For a new page pass a complete document to open_slide_canvas (mode free); for a 16:9 deck use mode slide and one section with class="slide" per slide. For additions send just the fragment to insert_html_block. Supply width, anchor it with place, and let the compiler measure height. Start in normal flow; do not bake page offsets into the fragment.
- Use a clear heading, short labels in everyday language, high contrast, generous margins and consistent 8/16/24 spacing. Prefer simple grid or flex layouts with explicit gaps. Leave room for wrapping. Avoid clipped fixed heights, sticky navigation and overlapping absolute layers.
- Match the document's fonts. Curated open-source families: Inter, Plus Jakarta Sans, DM Sans, Space Grotesk, Roboto, Open Sans, Montserrat, Playfair Display, Lora, Merriweather, JetBrains Mono, Fira Code. Use one body family with a fallback, 16px/1.5 body and 32px/1.2 headings as starting points. Specify the weights you need.
- Draw icons inline, with explicit size and viewBox, e.g. <svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 8h12M9 3l5 5-5 5" fill="none" stroke="currentColor"/></svg>. Pair with a text label. Avoid remote sprites, scripts, inline handlers or embedded apps. Use safe links (https, http, mailto, tel, #anchor).

# Script-free widgets
Use one fragment as insert_html_block.html with width and place. Give each instance unique group and destination IDs. Match each tab target to a panel ID; select one tab and hide the others' panels. Use Preview to try the interactions. Fields are local, not a submission service. Replace example prices and links with confirmed values.

## Tabs
```html
<div role="tablist" data-tab-group="plans" style="display:flex;gap:12px;margin-bottom:12px">
  <button role="tab" data-tab-target="basic" aria-selected="true">Basic</button>
  <button role="tab" data-tab-target="plus" aria-selected="false">Plus</button>
</div>
<div role="tabpanel" id="basic">One seat</div>
<div role="tabpanel" id="plus" hidden>Five seats</div>
```

## FAQ
```html
<details style="padding:16px;background:#eef4ff;border-radius:12px">
  <summary>Can I change plans?</summary><p>Yes, at the start of each month.</p>
</details>
```

## Call to action and copy
```html
<div style="display:flex;align-items:center;gap:16px">
  <a href="https://example.org/" style="background:#17395c;color:white;padding:12px 20px;border-radius:10px">View plans ↗</a>
  <button data-copy="WELCOME">Copy offer code</button><a href="#terms">Terms</a>
</div><p id="terms">New customers only.</p>
```

## Pricing cards
```html
<section style="display:grid;grid-template-columns:1fr 1fr;gap:16px">
  <article style="padding:20px;background:#f0f5ff;border-radius:14px"><strong>Basic</strong><p>€9 per month</p></article>
  <article style="padding:20px;background:#effbf3;border-radius:14px"><strong>Plus</strong><p>€24 per month</p></article>
</section>
```

## Local form
```html
<form style="display:grid;gap:12px;padding:20px;background:#f4f6fa">
  <label for="team">Team</label><input style="padding:10px" id="team" placeholder="Team name">
  <label for="plan">Plan</label><select style="padding:10px" id="plan"><option>Basic</option><option>Plus</option></select>
</form>
```

## Editable table
```html
<table style="width:100%;border-collapse:collapse">
  <tr style="background:#eef4ff"><th style="padding:12px">Plan</th><th>Seats</th></tr>
  <tr><td style="padding:12px">Plus</td><td>5</td></tr>
</table>
```
