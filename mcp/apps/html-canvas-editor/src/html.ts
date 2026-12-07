import { parseBorder, resolveComponentBorder } from "./color.ts";
import type { ArrowDash, ArrowHeads, ArrowStyle, Deck, Slide, SlideComponent, TextAlign } from "./types.ts";
import {
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  emptyDeck,
  emptySlide,
  renderArrowSvgMarkup,
  slideSize,
  syncArrowBounds,
  uid,
} from "./types.ts";

const DECK_MARKER = "deck-data";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function unescapeHtml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");
}

function normalizeComparableText(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeExportInlineHtml(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<\/?(?!(?:strong|b|em|i|u|s|mark|small|sub|sup|code|a|span|br|wbr)(?:[\s/>]|$))[a-z][^>]*>/gi, "")
    .replace(/(?:\s|\/)on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (full, d, s, u) => {
      const raw = (d ?? s ?? u ?? "").trim();
      const decoded = unescapeHtml(raw).replace(/[\s\u0000-\u001f]+/g, "");
      return /^(?:https?:|mailto:|tel:|#|\/)/i.test(decoded) ? full : "";
    })
    .replace(/javascript\s*:/gi, "");
}

function sanitizeBlockExportHtml(html: string): string {
  return html
    .replace(/<(?:script|iframe|object|embed|applet|base|meta|link|form)\b[\s\S]*?(?:<\/(?:script|iframe|object|embed|applet|form)>|>)/gi, "")
    .replace(/(?:\s|\/)on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(?:\s|\/)srcdoc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(?:javascript|vbscript)\s*:/gi, "");
}

function canExportInlineHtml(component: SlideComponent): boolean {
  if (!component.html || !/<[a-z]/i.test(component.html)) return false;
  if (!component.text) return true;
  return (
    normalizeComparableText(stripTags(component.html)) ===
    normalizeComparableText(component.text)
  );
}

/** djb2; enough to tell one export of a deck from the next. */
function stampOf(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) hash = ((hash * 33) ^ value.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

function hasInputs(deck: Deck): boolean {
  return deck.slides.some((slide) => slide.components.some((component) => component.type === "input"));
}

function textCss(component: SlideComponent): string {
  return [
    `font-size:${component.fontSize ?? 32}px`,
    `font-weight:${component.fontWeight ?? 500}`,
    `font-family:${component.fontFamily ?? "Inter, system-ui, sans-serif"}`,
    component.fontStyle && component.fontStyle !== "normal" ? `font-style:${component.fontStyle}` : "",
    component.textDecoration && component.textDecoration !== "none" ? `text-decoration:${component.textDecoration}` : "",
    `color:${component.color ?? "#111827"}`,
    `text-align:${component.textAlign ?? "left"}`,
    `line-height:${component.lineHeight ?? 1.25}`,
    component.letterSpacing != null ? `letter-spacing:${component.letterSpacing}px` : "",
    `white-space:pre-wrap`,
  ]
    .filter(Boolean)
    .join(";");
}

function cssSize(component: SlideComponent): string {
  const border = resolveComponentBorder(component);
  return [
    `position:absolute`,
    `left:${component.x}px`,
    `top:${component.y}px`,
    `width:${component.width}px`,
    `height:${component.height}px`,
    `opacity:${component.opacity}`,
    component.borderRadius != null
      ? `border-radius:${component.borderRadius}px`
      : "",
    component.background ? `background:${component.background}` : "",
    border ? `border:${border}` : "",
    component.padding != null ? `padding:${component.padding}px` : "",
    component.margin != null ? `margin:${component.margin}px` : "",
    component.boxShadow ? `box-shadow:${component.boxShadow}` : "",
    `box-sizing:border-box`,
    // Text and arrows spill rather than disappear when metrics or arrowheads extend slightly.
    component.type === "text" || component.type === "arrow" ? `overflow:visible` : `overflow:hidden`,
  ]
    .filter(Boolean)
    .join(";");
}

function renderComponent(component: SlideComponent): string {
  // Every style value is attribute-escaped: computed font stacks carry double
  // quotes ("Custom Brand Sans"), which would otherwise end the attribute early
  // and drop the font and everything declared after it.
  const normalized = component.type === "arrow" ? syncArrowBounds(component) : component;
  const groupAttr = normalized.groupId ? ` data-group="${escapeHtml(normalized.groupId)}"` : "";
  const common = `data-component="${normalized.type}" data-id="${normalized.id}" data-name="${escapeHtml(normalized.name)}"${groupAttr} style="${escapeHtml(cssSize(normalized))}"`;

  if (normalized.type === "text") {
    const innerMarkup = canExportInlineHtml(normalized)
      ? sanitizeExportInlineHtml(normalized.html!)
      : escapeHtml(normalized.text ?? "");
    return `<div ${common}><div style="${escapeHtml(textCss(normalized))}">${innerMarkup}</div></div>`;
  }

  if (normalized.type === "arrow") {
    const { svg, labelHtml, midLocalX, midLocalY } = renderArrowSvgMarkup(normalized);
    const strokeCol = escapeHtml(normalized.strokeColor || normalized.color || "#2563eb");
    const labelCol = escapeHtml(normalized.color || normalized.strokeColor || "#2563eb");
    const richLabelHtml =
      normalized.text && canExportInlineHtml(normalized)
        ? `<div class="arrow-label text" style="left:${Math.round(midLocalX * 10) / 10}px;top:${Math.round(midLocalY * 10) / 10}px;color:${labelCol};border-color:${strokeCol};font-size:${normalized.fontSize ?? 15}px;font-weight:${normalized.fontWeight ?? 600};font-family:${escapeHtml(normalized.fontFamily ?? "Inter, system-ui, sans-serif")}${normalized.fontStyle ? `;font-style:${escapeHtml(normalized.fontStyle)}` : ""}${normalized.textDecoration ? `;text-decoration:${escapeHtml(normalized.textDecoration)}` : ""}">${sanitizeExportInlineHtml(normalized.html!)}</div>`
        : labelHtml;
    const arrowAttrs = [
      `data-component-type="arrow"`,
      `data-x1="${normalized.x1}"`,
      `data-y1="${normalized.y1}"`,
      `data-x2="${normalized.x2}"`,
      `data-y2="${normalized.y2}"`,
      `data-arrow-style="${normalized.arrowStyle ?? "curved"}"`,
      `data-arrow-heads="${normalized.arrowHeads ?? "end"}"`,
      `data-arrow-dash="${normalized.arrowDash ?? "solid"}"`,
      `data-arrow-curve="${normalized.arrowCurve ?? -28}"`,
      `data-stroke-color="${strokeCol}"`,
      normalized.color ? `data-color="${escapeHtml(normalized.color)}"` : "",
      `data-stroke-width="${normalized.strokeWidth ?? 3}"`,
      normalized.text ? `data-label="${escapeHtml(normalized.text)}"` : "",
      normalized.fontSize ? `data-font-size="${normalized.fontSize}"` : "",
      normalized.fontWeight ? `data-font-weight="${normalized.fontWeight}"` : "",
      normalized.fontFamily ? `data-font-family="${escapeHtml(normalized.fontFamily)}"` : "",
      normalized.fontStyle ? `data-font-style="${escapeHtml(normalized.fontStyle)}"` : "",
      normalized.textDecoration ? `data-text-decoration="${escapeHtml(normalized.textDecoration)}"` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `<div ${common} ${arrowAttrs}>${svg}${richLabelHtml}</div>`;
  }

  if (normalized.type === "input") {
    // A real textarea, so the exported file can be typed into. The value is
    // its content; the newline after the tag is dropped by the HTML parser
    // and keeps a value that itself starts with a line break intact.
    return `<div ${common}><textarea data-field aria-label="${escapeHtml(normalized.name)}" placeholder="${escapeHtml(normalized.placeholder ?? "")}" spellcheck="false" style="${escapeHtml(textCss(normalized))}">\n${escapeHtml(normalized.text ?? "")}</textarea></div>`;
  }

  if (normalized.type === "image") {
    const src = escapeHtml(normalized.src ?? "");
    const fit = normalized.objectFit ?? "cover";
    return `<div ${common}><img src="${src}" alt="${escapeHtml(normalized.name)}" style="width:100%;height:100%;object-fit:${fit};display:block" /></div>`;
  }

  if (normalized.type === "html") {
    return `<div ${common}>${sanitizeBlockExportHtml(normalized.html ?? "")}</div>`;
  }

  return `<div ${common}></div>`;
}

function renderSlide(slide: Slide, index: number, deck: Deck): string {
  const { width, height } = slideSize(deck, slide);
  const overflow = deck.mode === "slide" ? "hidden" : "visible";
  // Build steps: the presentation script reveals these on click, in order.
  const body = slide.components
    .map((component) => {
      const html = renderComponent(component);
      const step = component.animation?.step;
      return step ? html.replace("<div data-component=", `<div data-step="${step}" data-component=`) : html;
    })
    .join("\n");
  return `<section class="slide" data-slide="${slide.id}" data-name="${escapeHtml(slide.name)}" style="width:${width}px;height:${height}px;background:${escapeHtml(slide.background)};overflow:${overflow}">
${body}
</section><!-- slide ${index + 1} -->`;
}

/** Keyframes for the effects in `AnimationEffect`; shared by export and editor preview. */
export const ANIMATION_KEYFRAMES = `@keyframes ld-fade{from{opacity:0}}
@keyframes ld-fade-up{from{opacity:0;transform:translateY(32px)}}
@keyframes ld-fade-down{from{opacity:0;transform:translateY(-32px)}}
@keyframes ld-fade-left{from{opacity:0;transform:translateX(32px)}}
@keyframes ld-fade-right{from{opacity:0;transform:translateX(-32px)}}
@keyframes ld-scale{from{opacity:0;transform:scale(.94)}}`;

/** Gap between click-revealed build steps when the deck plays on its own. */
export const STEP_GAP_MS = 450;

/**
 * `animation` shorthand for a layer, or "" when it has none. With `autoSteps`
 * (the editor's Play button) build steps are sequenced on a timer; the
 * exported presentation reveals them on click instead, so it leaves that out.
 */
export function animationValue(component: SlideComponent, autoSteps = true): string {
  const anim = component.animation;
  if (!anim) return "";
  const delay = anim.delay + (autoSteps && anim.step ? anim.step * STEP_GAP_MS : 0);
  return `ld-${anim.effect} ${anim.duration}ms cubic-bezier(.2,.7,.2,1) ${delay}ms both`;
}

/**
 * Preserved entrances. Each animated layer gets its own rule; they run when
 * the slide becomes active, build steps when the script reveals them, and
 * never for print or reduced-motion.
 */
function animationCss(deck: Deck): string {
  const rules = deck.slides.flatMap((slide) =>
    slide.components
      .filter((component) => component.animation)
      .map(
        (component) =>
          `.slide.active[data-slide="${slide.id}"] [data-id="${component.id}"]{animation:${animationValue(component, false)}}`,
      ),
  );
  if (!rules.length) return "";
  return `
    ${ANIMATION_KEYFRAMES}
    ${rules.join("\n    ")}
    @media print, (prefers-reduced-motion: reduce){ .slide [data-id]{animation:none!important} }
  `;
}

const PRESENTATION_CSS = `
    html, body { margin: 0; height: 100%; background: #0b1220; overflow: hidden; font-family: Inter, system-ui, sans-serif; }
    .deck { position: fixed; inset: 0; }
    .slide { position: absolute; left: 50%; top: 50%; display: none; overflow: hidden; transform: translate(-50%, -50%) scale(var(--s, 1)); transform-origin: center; box-shadow: 0 24px 80px rgba(0,0,0,.35); }
    .slide.active { display: block; }
    .slide.active [data-step].pending { opacity: 0 !important; animation: none !important; pointer-events: none; }
    .slide textarea[data-field] { display: block; width: 100%; height: 100%; box-sizing: border-box; margin: 0; padding: 0; border: 0; outline: 0; background: transparent; resize: none; overflow: auto; }
    .slide textarea[data-field]::placeholder { color: inherit; opacity: .45; }
    .slide [data-component="input"]:focus-within { outline: 3px solid #4469fc; outline-offset: 2px; }
    .slide .arrow-label { position: absolute; transform: translate(-50%, -50%); padding: 2px 8px; border-radius: 999px; background: #ffffff; border: 1.5px solid currentColor; white-space: nowrap; line-height: 1.3; box-shadow: 0 2px 6px rgba(15,23,42,.12); }
    .save { position: fixed; right: 16px; top: 12px; padding: 6px 10px; border: 0; border-radius: 8px; background: rgba(11,18,32,.82); color: #fff; font: inherit; font-size: 12px; cursor: pointer; opacity: 0; pointer-events: none; transition: opacity .4s; }
    body.hud .save, body.dirty .save { opacity: 1; pointer-events: auto; }
    body.dirty .save::after { content: " •"; color: #8fa5ff; }
    /* HUD: only while the pointer moves, so it never sits on a slide's own footer. */
    .counter, .hint, .progress { opacity: 0; transition: opacity .4s; pointer-events: none; user-select: none; }
    body.hud .counter, body.hud .hint, body.hud .progress { opacity: 1; }
    .counter { position: fixed; right: 16px; bottom: 12px; padding: 3px 8px; border-radius: 6px; background: rgba(11,18,32,.7); color: rgba(255,255,255,.75); font-size: 12px; letter-spacing: .02em; }
    .progress { position: fixed; left: 0; bottom: 0; height: 2px; width: 0; background: #4469fc; transition: width .25s ease, opacity .4s; }
    .hint { position: fixed; left: 16px; bottom: 10px; padding: 3px 8px; border-radius: 6px; background: rgba(11,18,32,.7); color: rgba(255,255,255,.6); font-size: 12px; }
    body.overview .deck { overflow: auto; padding: 32px; display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 24px; align-content: start; }
    body.overview .slide { display: block; position: relative; left: auto; top: auto; transform: none; zoom: 0.2; cursor: pointer; outline: 8px solid transparent; }
    body.overview .slide.active { outline-color: #4469fc; }
    body.overview .slide [data-step].pending { opacity: 1 !important; }
    body.overview .slide textarea { pointer-events: none; }
    body.overview .counter, body.overview .progress, body.overview .hint { display: none; }
    @page { size: ${SLIDE_WIDTH}px ${SLIDE_HEIGHT}px; margin: 0; }
    @media print {
      html, body { background: #fff; overflow: visible; height: auto; }
      .deck { position: static; }
      .slide { display: block; position: relative; left: auto; top: auto; transform: none; box-shadow: none; page-break-after: always; }
      .slide [data-step].pending { opacity: 1 !important; }
      .counter, .progress, .hint, .save { display: none; }
    }`;

const PRESENTATION_SCRIPT = `<script>
(function(){
var slides=[].slice.call(document.querySelectorAll(".slide")),n=slides.length,i=0,body=document.body;
var counter=document.querySelector(".counter"),progress=document.querySelector(".progress"),hint=document.querySelector(".hint");
var fields=[].slice.call(document.querySelectorAll("textarea[data-field]")),deckEl=document.querySelector(".deck"),saveBtn=document.querySelector(".save");
function isField(t){return !!(t&&t.closest&&t.closest("textarea,input,select,[contenteditable]"))}
function fit(){var cur=slides[i];var sw=cur&&parseFloat(cur.style.width)||${SLIDE_WIDTH},sh=cur&&parseFloat(cur.style.height)||${SLIDE_HEIGHT};var s=Math.min(innerWidth/sw,innerHeight/sh);document.documentElement.style.setProperty("--s",s)}
function steps(s){return [].slice.call(s.querySelectorAll("[data-step]"))}
function pending(s){return steps(s).filter(function(e){return e.classList.contains("pending")})}
function show(k,fromBack){i=Math.max(0,Math.min(n-1,k));slides.forEach(function(s,j){s.classList.toggle("active",j===i)});
 steps(slides[i]).forEach(function(e){e.classList.toggle("pending",!fromBack)});
 fit();
 counter.textContent=(i+1)+" / "+n;progress.style.width=((i+1)/n*100)+"%";history.replaceState(null,"","#"+(i+1))}
function next(){var p=pending(slides[i]);if(p.length){var m=Math.min.apply(null,p.map(function(e){return +e.dataset.step}));p.forEach(function(e){if(+e.dataset.step===m)e.classList.remove("pending")});return}if(i<n-1)show(i+1)}
function prev(){var shown=steps(slides[i]).filter(function(e){return !e.classList.contains("pending")});if(shown.length){var m=Math.max.apply(null,shown.map(function(e){return +e.dataset.step}));shown.forEach(function(e){if(+e.dataset.step===m)e.classList.add("pending")});return}if(i>0)show(i-1,true)}
function overview(on){body.classList.toggle("overview",on);if(on&&slides[i].scrollIntoView)slides[i].scrollIntoView({block:"center"})}
addEventListener("resize",fit);fit();
show(Math.max(0,(parseInt(location.hash.slice(1),10)||1)-1));
var storeKey="ld-fields:"+location.pathname,stamp=deckEl.getAttribute("data-stamp")||"";
function fieldId(f){return f.parentNode.getAttribute("data-id")}
function values(){var v={};fields.forEach(function(f){v[fieldId(f)]=f.value});return v}
function remember(){try{localStorage.setItem(storeKey,JSON.stringify({stamp:stamp,values:values()}))}catch(_){}}
try{var kept=JSON.parse(localStorage.getItem(storeKey)||"null");
 if(kept&&kept.stamp===stamp&&kept.values)fields.forEach(function(f){var v=kept.values[fieldId(f)];if(typeof v==="string"&&v!==f.value){f.value=v;body.classList.add("dirty")}})}catch(_){}
fields.forEach(function(f){f.addEventListener("input",function(){body.classList.add("dirty");remember()})});
function save(){
 var v=values(),root=document.documentElement.cloneNode(true),tag=root.querySelector("#deck-data"),copies=root.querySelectorAll("textarea[data-field]");
 fields.forEach(function(f,k){copies[k].textContent="\\n"+f.value});
 try{var d=JSON.parse(tag.textContent);d.slides.forEach(function(s){s.components.forEach(function(c){if(typeof v[c.id]==="string")c.text=v[c.id]})});
  d.updatedAt=new Date().toISOString();tag.textContent=JSON.stringify(d).replace(/</g,"\\\\u003c")}catch(_){}
 root.removeAttribute("style");root.querySelector("body").removeAttribute("class");
 root.querySelector(".deck").setAttribute("data-stamp",String(Date.now()));
 [].forEach.call(root.querySelectorAll(".active,.pending"),function(e){e.classList.remove("active","pending")});
 var a=document.createElement("a");a.href=URL.createObjectURL(new Blob(["<!DOCTYPE html>\\n"+root.outerHTML+"\\n"],{type:"text/html"}));
 a.download=decodeURIComponent(location.pathname.split("/").pop()||"")||"deck.html";a.click();
 setTimeout(function(){URL.revokeObjectURL(a.href)},1000);body.classList.remove("dirty")}
if(saveBtn)saveBtn.addEventListener("click",save);
addEventListener("keydown",function(e){
 if((e.metaKey||e.ctrlKey)&&!e.altKey&&(e.key==="s"||e.key==="S")&&fields.length){e.preventDefault();save();return}
 if(isField(e.target)){if(e.key==="Escape")e.target.blur();return}
 if(e.metaKey||e.ctrlKey||e.altKey)return;
 if(["ArrowRight","ArrowDown"," ","PageDown","Enter"].indexOf(e.key)>-1){e.preventDefault();body.classList.contains("overview")?show(i+1):next()}
 else if(["ArrowLeft","ArrowUp","PageUp","Backspace"].indexOf(e.key)>-1){e.preventDefault();body.classList.contains("overview")?show(i-1):prev()}
 else if(e.key==="Home"){e.preventDefault();show(0)}else if(e.key==="End"){e.preventDefault();show(n-1)}
 else if(e.key==="Escape"||e.key==="o"){overview(!body.classList.contains("overview"))}
 else if(e.key==="f"){document.fullscreenElement?document.exitFullscreen():document.documentElement.requestFullscreen&&document.documentElement.requestFullscreen()}
});
var leftField=false;document.addEventListener("mousedown",function(e){var a=document.activeElement;leftField=isField(a)&&e.target!==a});
document.addEventListener("click",function(e){
 var left=leftField;leftField=false;
 if(e.target.closest("a,button")){return}
 var s=e.target.closest(".slide");
 if(body.classList.contains("overview")){if(s){show(slides.indexOf(s),true);overview(false)}return}
 if(left||e.target.closest("input,textarea,select")){return}
 e.clientX<innerWidth*0.2?prev():next()});
var tx=null;addEventListener("touchstart",function(e){tx=isField(e.target)?null:e.touches[0].clientX},{passive:true});
addEventListener("touchend",function(e){if(tx===null)return;var dx=e.changedTouches[0].clientX-tx;tx=null;if(Math.abs(dx)>40){dx<0?next():prev()}});
addEventListener("hashchange",function(){var k=(parseInt(location.hash.slice(1),10)||1)-1;if(k!==i)show(k,true)});
var hudTimer;function hud(){body.classList.add("hud");clearTimeout(hudTimer);hudTimer=setTimeout(function(){body.classList.remove("hud")},2500)}
addEventListener("mousemove",hud);addEventListener("touchstart",hud,{passive:true});hud();
setTimeout(function(){if(hint)hint.remove()},8000);
})();
</script>`;

export function deckToHtml(deck: Deck): string {
  // No id: an exported file re-imported elsewhere must get its own deck.
  const payload = JSON.stringify({ ...deck, id: undefined, rawHtml: undefined });
  const animations = animationCss(deck);
  // Fillable decks get a stamp (typed text is remembered per export) and a way to save a filled-in copy.
  const fillable = hasInputs(deck);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(deck.title)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
${deck.fontCss ? `  <style>\n${deck.fontCss.replace(/<\/style/gi, "")}\n  </style>\n` : ""}  <style>${PRESENTATION_CSS}${animations}
  </style>
</head>
<body>
  <main class="deck" data-mode="${escapeHtml(deck.mode ?? "free")}"${fillable ? ` data-stamp="${stampOf(payload)}"` : ""}>
${deck.slides.map((slide, index) => renderSlide(slide, index, deck)).join("\n")}
  </main>
  <div class="counter"></div>
  <div class="progress"></div>
  <div class="hint">← → to navigate · Esc overview · F full screen${fillable ? " · click a field to type · ⌘/Ctrl+S saves a copy" : ""}</div>
${fillable ? `  <button class="save" type="button" title="Download this file with the fields filled in (⌘/Ctrl+S)">Save copy</button>\n` : ""}
  <script type="application/json" id="${DECK_MARKER}">${payload.replaceAll("<", "\\u003c")}</script>
${PRESENTATION_SCRIPT}
</body>
</html>
`;
}

export function fileSlug(title: string): string {
  return (title || "deck")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "deck";
}

function parseDeckJson(html: string): Deck | null {
  const match = html.match(
    /<script type="application\/json" id="deck-data">([\s\S]*?)<\/script>/,
  );
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]) as Deck;
    if (!parsed?.slides?.length) return null;
    return {
      ...parsed,
      width: parsed.width && parsed.width > 0 ? parsed.width : SLIDE_WIDTH,
      height: parsed.height && parsed.height > 0 ? parsed.height : SLIDE_HEIGHT,
      mode: parsed.mode ?? "free",
    };
  } catch {
    return null;
  }
}

function attr(tag: string, name: string): string {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"|\\b${name}\\s*=\\s*'([^']*)'`, "i"));
  return match?.[1] ?? match?.[2] ?? "";
}

function styleValue(style: string, name: string): string {
  const match = style.match(new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, "i"));
  return match?.[1]?.trim() ?? "";
}

function px(value: string, fallback: number): number {
  const match = value.match(/(-?[\d.]+)/);
  return match ? Number(match[1]) : fallback;
}

function parseExportedDeck(html: string): Deck | null {
  if (!html.includes("data-component=") && !html.includes("data-component-type=")) return null;
  const blocks = [
    ...html.matchAll(
      /<section\b([^>]*)>([\s\S]*?)<\/section>/gi,
    ),
  ];
  if (!blocks.length) return null;
  const slides: Slide[] = [];
  for (const block of blocks) {
    const sectionTag = block[1] ?? "";
    const body = block[2] ?? "";
    const style = attr(sectionTag, "style");
    const slideW = px(styleValue(style, "width"), SLIDE_WIDTH);
    const slideH = px(styleValue(style, "height"), SLIDE_HEIGHT);
    const slide: Slide = {
      id: attr(sectionTag, "data-slide") || uid("slide"),
      name: attr(sectionTag, "data-name") || `Slide ${slides.length + 1}`,
      background: styleValue(style, "background") || "#ffffff",
      width: slideW !== SLIDE_WIDTH ? slideW : undefined,
      height: slideH !== SLIDE_HEIGHT ? slideH : undefined,
      components: [],
    };
    for (const match of body.matchAll(
      /<div\b([^>]*data-component(?:-type)?="([^"]+)"[^>]*)>([\s\S]*?)<\/div>(?=\s*(?:<div\b[^>]*data-component(?:-type)?=|$))/gi,
    )) {
      const tag = match[1] ?? "";
      const type = (attr(tag, "data-component") || attr(tag, "data-component-type") || match[2]) as SlideComponent["type"];
      const inner = match[3] ?? "";
      const boxStyle = unescapeHtml(attr(tag, "style"));
      const borderStr = styleValue(boxStyle, "border") || undefined;
      const parsedBorder = borderStr ? parseBorder(borderStr) : undefined;
      const component: SlideComponent = {
        id: attr(tag, "data-id") || uid(type),
        type,
        name: unescapeHtml(attr(tag, "data-name")) || type,
        x: px(styleValue(boxStyle, "left"), 0),
        y: px(styleValue(boxStyle, "top"), 0),
        width: px(styleValue(boxStyle, "width"), 200),
        height: px(styleValue(boxStyle, "height"), 80),
        opacity: Number(styleValue(boxStyle, "opacity") || 1),
        background: styleValue(boxStyle, "background") || undefined,
        borderRadius: styleValue(boxStyle, "border-radius") ? px(styleValue(boxStyle, "border-radius"), 0) : undefined,
        border: borderStr,
        borderWidth: parsedBorder && parsedBorder.width > 0 ? parsedBorder.width : undefined,
        borderStyle: parsedBorder && parsedBorder.width > 0 ? parsedBorder.style : undefined,
        borderColor: parsedBorder && parsedBorder.width > 0 ? parsedBorder.color : undefined,
        padding: styleValue(boxStyle, "padding") ? px(styleValue(boxStyle, "padding"), 0) : undefined,
        margin: styleValue(boxStyle, "margin") ? px(styleValue(boxStyle, "margin"), 0) : undefined,
        boxShadow: styleValue(boxStyle, "box-shadow") || undefined,
        groupId: unescapeHtml(attr(tag, "data-group")) || undefined,
      };
      if (type === "arrow") {
        component.x1 = px(attr(tag, "data-x1"), component.x + 24);
        component.y1 = px(attr(tag, "data-y1"), component.y + Math.round(component.height / 2));
        component.x2 = px(attr(tag, "data-x2"), component.x + component.width - 24);
        component.y2 = px(attr(tag, "data-y2"), component.y + Math.round(component.height / 2));
        component.arrowStyle = (attr(tag, "data-arrow-style") as ArrowStyle) || "curved";
        component.arrowHeads = (attr(tag, "data-arrow-heads") as ArrowHeads) || "end";
        component.arrowDash = (attr(tag, "data-arrow-dash") as ArrowDash) || "solid";
        component.arrowCurve = attr(tag, "data-arrow-curve") ? Number(attr(tag, "data-arrow-curve")) : -28;
        component.strokeColor = unescapeHtml(attr(tag, "data-stroke-color")) || "#2563eb";
        component.color = unescapeHtml(attr(tag, "data-color")) || component.strokeColor;
        component.strokeWidth = attr(tag, "data-stroke-width") ? Number(attr(tag, "data-stroke-width")) : 3;
        const labelAttr = unescapeHtml(attr(tag, "data-label"));
        if (labelAttr) component.text = labelAttr;
        const labelNodeHtml = inner.match(/<div\b[^>]*class="[^"]*\barrow-label\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*$/i)?.[1] ?? "";
        if (/<(?:strong|b|em|i|u|s|mark|small|sub|sup|code|a|span|br)\b/i.test(labelNodeHtml)) {
          component.html = sanitizeExportInlineHtml(labelNodeHtml);
        }
        if (attr(tag, "data-font-size")) component.fontSize = Number(attr(tag, "data-font-size"));
        if (attr(tag, "data-font-weight")) component.fontWeight = Number(attr(tag, "data-font-weight"));
        if (attr(tag, "data-font-family")) component.fontFamily = unescapeHtml(attr(tag, "data-font-family"));
        const arrowFontStyle = attr(tag, "data-font-style");
        if (arrowFontStyle === "italic" || arrowFontStyle === "normal") component.fontStyle = arrowFontStyle;
        if (attr(tag, "data-text-decoration")) component.textDecoration = unescapeHtml(attr(tag, "data-text-decoration"));
        slide.components.push(syncArrowBounds(component));
        continue;
      }
      if (type === "text") {
        const textStyle = unescapeHtml(inner.match(/style="([^"]*)"/)?.[1] ?? "");
        const innerContent = inner
          .replace(/^\s*<div\b[^>]*>/i, "")
          .replace(/<\/div>\s*$/i, "");
        if (/<(?:strong|b|em|i|u|s|mark|small|sub|sup|code|a|span|br)\b/i.test(innerContent)) {
          component.html = sanitizeExportInlineHtml(innerContent);
        }
        component.text = innerContent
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<[^>]+>/g, "")
          .replaceAll("&amp;", "&")
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&quot;", '"');
        component.fontSize = px(styleValue(textStyle, "font-size"), 32);
        component.fontWeight = Number(styleValue(textStyle, "font-weight") || 500);
        component.fontFamily = styleValue(textStyle, "font-family") || undefined;
        const fontStyle = styleValue(textStyle, "font-style");
        if (fontStyle === "italic" || fontStyle === "normal") component.fontStyle = fontStyle;
        const textDeco = styleValue(textStyle, "text-decoration");
        if (textDeco) {
          component.textDecoration = textDeco;
        }
        component.color = styleValue(textStyle, "color") || "#111827";
        component.textAlign = (styleValue(textStyle, "text-align") as TextAlign) || "left";
        if (styleValue(textStyle, "line-height")) {
          component.lineHeight = Number(styleValue(textStyle, "line-height")) || 1.25;
        }
        if (styleValue(textStyle, "letter-spacing")) {
          component.letterSpacing = px(styleValue(textStyle, "letter-spacing"), 0);
        }
      }
      if (type === "input") {
        const fieldTag = inner.match(/<textarea\b([^>]*)>/i)?.[1] ?? "";
        const fieldStyle = unescapeHtml(attr(fieldTag, "style"));
        component.text = unescapeHtml(inner.replace(/^[\s\S]*?<textarea\b[^>]*>\n?/i, "").replace(/<\/textarea>[\s\S]*$/i, ""));
        component.placeholder = unescapeHtml(attr(fieldTag, "placeholder"));
        component.fontSize = px(styleValue(fieldStyle, "font-size"), 32);
        component.fontWeight = Number(styleValue(fieldStyle, "font-weight") || 500);
        component.fontFamily = styleValue(fieldStyle, "font-family") || undefined;
        const fontStyle = styleValue(fieldStyle, "font-style");
        if (fontStyle === "italic" || fontStyle === "normal") component.fontStyle = fontStyle;
        const textDeco = styleValue(fieldStyle, "text-decoration");
        if (textDeco) {
          component.textDecoration = textDeco;
        }
        component.color = styleValue(fieldStyle, "color") || "#111827";
        component.textAlign = (styleValue(fieldStyle, "text-align") as TextAlign) || "left";
        component.lineHeight = Number(styleValue(fieldStyle, "line-height")) || undefined;
        if (styleValue(fieldStyle, "letter-spacing")) {
          component.letterSpacing = px(styleValue(fieldStyle, "letter-spacing"), 0);
        }
      }
      if (type === "image") {
        component.src = inner.match(/src="([^"]*)"/)?.[1] ?? "";
      }
      if (type === "html") {
        component.html = sanitizeBlockExportHtml(inner);
      }
      slide.components.push(component);
    }
    slides.push(slide);
  }
  if (!slides.some((slide) => slide.components.length)) return null;
  const title = unescapeHtml(html.match(/<title>([^<]+)<\/title>/i)?.[1] ?? "Imported deck");
  const mainMode = html.match(/<main\b[^>]*class="[^"]*\bdeck\b[^"]*"[^>]*\bdata-mode="(slide|free)"/i)?.[1] as "slide" | "free" | undefined;
  const firstSlide = slides[0];
  return {
    title,
    width: firstSlide?.width ?? SLIDE_WIDTH,
    height: firstSlide?.height ?? SLIDE_HEIGHT,
    mode: mainMode ?? "free",
    slides,
    source: "user",
    updatedAt: new Date().toISOString(),
  };
}

function sectionLooksLikeSlide(sectionMarkup: string): boolean {
  const openTag = sectionMarkup.match(/^\s*<section\b[^>]*>/i)?.[0] ?? "";
  if (/\bdata-slide\b/i.test(openTag)) return true;
  if (/class\s*=\s*["'][^"']*\bslide\b[^"']*["']/i.test(openTag)) return true;
  const inline = attr(openTag, "style");
  if (/\b(?:100vh|1080px|720px|1920px)\b/i.test(inline)) return true;
  if (/aspect-ratio\s*:\s*16\s*\/\s*9/i.test(inline)) return true;
  return false;
}

export function isSlideDeckMarkup(html: string): boolean {
  if (/\bdata-slide\b/i.test(html)) return true;
  if (/class\s*=\s*["'][^"']*\bslide\b[^"']*["']/i.test(html)) return true;
  const sections = [...html.matchAll(/<section\b[^>]*>[\s\S]*?<\/section>/gi)].map((m) => m[0]);
  if (sections.length > 1 && sections.every(sectionLooksLikeSlide)) return true;
  return false;
}

function splitSlideMarkup(html: string): string[] {
  const slideDivs = [
    ...html.matchAll(/<div\b[^>]*class="[^"]*\bslide\b[^"]*"[^>]*>[\s\S]*?<\/div>/gi),
    ...html.matchAll(/<section\b[^>]*class="[^"]*\bslide\b[^"]*"[^>]*>[\s\S]*?<\/section>/gi),
    ...html.matchAll(/<section\b[^>]*data-slide[^>]*>[\s\S]*?<\/section>/gi),
  ].map((match) => match[0]);
  if (slideDivs.length) return slideDivs;

  const sections = [...html.matchAll(/<section\b[^>]*>[\s\S]*?<\/section>/gi)].map((m) => m[0]);
  if (sections.length >= 1 && sections.every(sectionLooksLikeSlide)) {
    return sections;
  }
  return [html];
}

function stripTags(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

function extractInlineHtmlMarkup(inner: string): string | undefined {
  if (!/<(?:strong|b|em|i|u|s|mark|small|sub|sup|code|a|span|br)\b/i.test(inner)) {
    return undefined;
  }
  return sanitizeExportInlineHtml(inner.trim());
}

function extractApproxSlide(markup: string, index: number): Slide {
  const slide = emptySlide(`Slide ${index + 1}`);
  const bodyTag = markup.match(/<body\b[^>]*>/i)?.[0] ?? "";
  const open = markup.match(/^\s*<(?:section|div|main|article)\b[^>]*>/i)?.[0] ?? "";
  const rootStyle = [attr(bodyTag, "style"), attr(open, "style")].filter(Boolean).join(";");
  const bg =
    styleValue(rootStyle, "background") ||
    styleValue(rootStyle, "background-color");
  if (bg) slide.background = bg;
  const rootW = px(styleValue(rootStyle, "width"), 0);
  const rootH = px(styleValue(rootStyle, "height") || styleValue(rootStyle, "min-height"), 0);
  if (rootW >= 120) slide.width = rootW;
  if (rootH >= 80) slide.height = rootH;

  const cleaned = markup
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<head\b[\s\S]*?<\/head>/gi, "");

  // Extract styled container cards/boxes if they have explicit backgrounds or borders
  let y = 80;
  for (const boxMatch of cleaned.matchAll(/<(div|section|article|aside|header|footer|button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const attrs = boxMatch[2] ?? "";
    const inline = attr(attrs, "style");
    if (!inline) continue;
    const boxBg = styleValue(inline, "background") || styleValue(inline, "background-color");
    const boxBorder = styleValue(inline, "border");
    if (!boxBg && !boxBorder) continue;
    const w = px(styleValue(inline, "width"), 480);
    const h = px(styleValue(inline, "height"), 160);
    const x = px(styleValue(inline, "left"), 80);
    const top = styleValue(inline, "top") ? px(styleValue(inline, "top"), y) : y;
    const radius = styleValue(inline, "border-radius") ? px(styleValue(inline, "border-radius"), 0) : undefined;
    const pad = styleValue(inline, "padding") ? px(styleValue(inline, "padding"), 0) : undefined;
    slide.components.push({
      id: uid("container"),
      type: "container",
      name: attr(attrs, "data-name") || attr(attrs, "class").split(/\s+/)[0] || "Container",
      x,
      y: top,
      width: w,
      height: h,
      opacity: Number(styleValue(inline, "opacity") || 1),
      background: boxBg || undefined,
      border: boxBorder || undefined,
      borderRadius: radius,
      padding: pad,
    });
  }

  // Extract block-level text elements, keeping inline children (<span>, <strong>, <em>, <a>, etc.)
  // inside their parent text layer unless a leading badge/pill span is present.
  const texts = [
    ...cleaned.matchAll(
      /<(h[1-6]|p|li|blockquote|button|label|dt|dd|th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi,
    ),
  ];
  for (const match of texts) {
    let inner = match[3] ?? "";
    if (/<(div|p|h[1-6]|ul|ol|table|section|article)\b/i.test(inner)) continue;
    const tag = (match[1] ?? "p").toLowerCase();
    const attrs = match[2] ?? "";
    const inline = attr(attrs, "style");
    const slot = attr(attrs, "data-slot") || attr(attrs, "data-name");

    let textX = px(styleValue(inline, "left"), 80);
    const top = styleValue(inline, "top") ? px(styleValue(inline, "top"), y) : y;

    // Check for a leading badge/pill span (e.g. <span class="badge">VERIFY</span>) inside a list item or row
    const leadingSpanMatch = inner.match(
      /^\s*<span\b([^>]*(?:class\s*=\s*["'][^"']*(?:badge|tag|pill|chip|status|label)[^"']*["']|background)[^>]*)>([\s\S]*?)<\/span>\s*/i,
    );
    if (leadingSpanMatch) {
      const badgeAttrs = leadingSpanMatch[1] ?? "";
      const badgeStyle = attr(badgeAttrs, "style");
      const badgeText = stripTags(leadingSpanMatch[2] ?? "");
      if (badgeText) {
        const badgeW = px(styleValue(badgeStyle, "width"), Math.max(64, badgeText.length * 10 + 20));
        const badgeH = px(styleValue(badgeStyle, "height"), 28);
        const badgeBg = styleValue(badgeStyle, "background") || styleValue(badgeStyle, "background-color") || "#fef3c7";
        const badgeColor = styleValue(badgeStyle, "color") || "#92400e";
        const badgeRadius = styleValue(badgeStyle, "border-radius") ? px(styleValue(badgeStyle, "border-radius"), 6) : 6;
        slide.components.push({
          id: uid("container"),
          type: "container",
          name: attr(badgeAttrs, "class").split(/\s+/)[0] || "Badge",
          x: textX,
          y: top,
          width: badgeW,
          height: badgeH,
          opacity: 1,
          background: badgeBg,
          borderRadius: badgeRadius,
        });
        slide.components.push({
          id: uid("text"),
          type: "text",
          name: badgeText,
          x: textX + 8,
          y: top + 4,
          width: badgeW - 8,
          height: badgeH,
          opacity: 1,
          text: badgeText,
          fontSize: px(styleValue(badgeStyle, "font-size"), 12),
          fontWeight: Number(styleValue(badgeStyle, "font-weight")) || 700,
          fontFamily: styleValue(badgeStyle, "font-family") || "Inter, system-ui, sans-serif",
          color: badgeColor,
          textAlign: "left",
          lineHeight: 1.2,
        });
        textX += badgeW + 16;
        inner = inner.slice(leadingSpanMatch[0].length);
      }
    }

    const text = stripTags(inner);
    if (text.length < 1) continue;
    const defaultSize =
      tag === "h1" ? 56 : tag === "h2" ? 40 : tag === "h3" ? 28 : tag === "h4" ? 24 : 22;
    const fontSize = px(styleValue(inline, "font-size"), defaultSize);
    const fontWeight = Number(styleValue(inline, "font-weight")) || (tag.startsWith("h") ? 600 : tag === "dt" || tag === "th" ? 600 : 400);
    const color = styleValue(inline, "color") || "#111827";
    const textAlign = (styleValue(inline, "text-align") as TextAlign) || "left";
    const fontStyle = styleValue(inline, "font-style") === "italic" ? "italic" : undefined;
    const textDecoration =
      styleValue(inline, "text-decoration").includes("underline")
        ? "underline"
        : styleValue(inline, "text-decoration").includes("line-through")
          ? "line-through"
          : undefined;
    const bg = styleValue(inline, "background") || styleValue(inline, "background-color") || undefined;
    const border = styleValue(inline, "border") || undefined;
    const borderRadius = styleValue(inline, "border-radius") ? px(styleValue(inline, "border-radius"), 0) : undefined;
    const padding = styleValue(inline, "padding") ? px(styleValue(inline, "padding"), 0) : undefined;
    const availW = Math.max(320, (slide.width ?? SLIDE_WIDTH) - textX - 80);
    const width = px(styleValue(inline, "width"), availW);
    const height = px(
      styleValue(inline, "height"),
      Math.max(48, Math.ceil(text.length / 48) * (fontSize + 12) + (padding ? padding * 2 : 0)),
    );

    slide.components.push({
      id: uid("text"),
      type: "text",
      name: slot || tag,
      x: textX,
      y: top,
      width,
      height,
      opacity: Number(styleValue(inline, "opacity") || 1),
      text,
      html: extractInlineHtmlMarkup(inner),
      fontSize,
      fontWeight,
      fontFamily: styleValue(inline, "font-family") || "Inter, system-ui, sans-serif",
      fontStyle,
      textDecoration,
      color,
      textAlign,
      lineHeight: Number(styleValue(inline, "line-height")) || 1.25,
      background: bg,
      border,
      borderRadius,
      padding,
    });
    if (!styleValue(inline, "top")) {
      y = top + height + 24;
    } else {
      y = Math.max(y, top + height + 24);
    }
  }

  for (const match of cleaned.matchAll(/<img\b([^>]*\bsrc="([^"]+)"[^>]*)>/gi)) {
    const attrs = match[1] ?? "";
    const inline = attr(attrs, "style");
    const w = px(styleValue(inline, "width") || attr(attrs, "width"), 640);
    const h = px(styleValue(inline, "height") || attr(attrs, "height"), 360);
    slide.components.push({
      id: uid("image"),
      type: "image",
      name: attr(attrs, "alt") || "Image",
      x: px(styleValue(inline, "left"), 120),
      y: styleValue(inline, "top") ? px(styleValue(inline, "top"), y) : y,
      width: w,
      height: h,
      opacity: 1,
      src: match[2],
      objectFit: "cover",
    });
    y += h + 24;
  }

  if (!slide.components.length) {
    slide.components.push({
      id: uid("html"),
      type: "html",
      name: "Imported HTML",
      x: 0,
      y: 0,
      width: slide.width ?? SLIDE_WIDTH,
      height: slide.height ?? SLIDE_HEIGHT,
      opacity: 1,
      html: sanitizeBlockExportHtml(markup.trim()),
    });
  } else if (!slide.height && y + 80 > SLIDE_HEIGHT) {
    // Allow tall HTML documents to grow naturally instead of boxing at 1080px
    slide.height = y + 80;
  }
  return slide;
}

export function htmlToDeck(html: string): Deck {
  const existing = parseDeckJson(html);
  if (existing) return existing;

  const exported = parseExportedDeck(html);
  if (exported) return exported;

  const trimmed = html.trim();
  if (!trimmed) return emptyDeck("Imported deck");

  const title = html.match(/<title>([^<]+)<\/title>/i)?.[1] ?? "Imported deck";
  const deck = emptyDeck(title);
  deck.rawHtml = trimmed;
  deck.mode = isSlideDeckMarkup(trimmed) ? "slide" : "free";
  deck.slides = splitSlideMarkup(trimmed).map((block, index) =>
    extractApproxSlide(block, index),
  );
  const first = deck.slides[0];
  if (first?.width) deck.width = first.width;
  if (first?.height) deck.height = first.height;
  return deck;
}

export function deckSummary(deck: Deck): string {
  return `${deck.title} · ${deck.slides.length} slide${deck.slides.length === 1 ? "" : "s"} · ${deck.source} · ${deck.updatedAt}`;
}
