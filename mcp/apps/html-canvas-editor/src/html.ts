import { cssColorValue, parseBorder, resolveComponentBorder } from "./color.ts";
import {
  ensureDeckFontImports,
  getCustomFontUrls,
  isAllowedFontUrl,
  normalizeFontCssOrder,
} from "./fonts.ts";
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
    `white-space:${component.whiteSpace ?? "pre-wrap"}`,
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
    @media print {
      html, body { background: #fff; overflow: visible; height: auto; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .deck { position: static; }
      .slide { display: block; position: relative; left: auto; top: auto; transform: none; box-shadow: none; overflow: hidden !important; break-after: page; page-break-after: always; break-inside: avoid; page-break-inside: avoid; }
      .slide:last-child { break-after: auto; page-break-after: auto; }
      .slide [data-step].pending { opacity: 1 !important; }
      .counter, .progress, .hint, .save { display: none; }
    }`;

export function printPageCss(deck: Deck): string {
  const first = deck.slides[0]
    ? slideSize(deck, deck.slides[0])
    : { width: deck.width || SLIDE_WIDTH, height: deck.height || SLIDE_HEIGHT };
  const baseW = Math.max(1, Math.round(first.width));
  const baseH = Math.max(1, Math.round(first.height));
  const rules: string[] = [`@page { size: ${baseW}px ${baseH}px; margin: 0; }`];
  deck.slides.forEach((slide, index) => {
    const size = slideSize(deck, slide);
    const w = Math.max(1, Math.round(size.width));
    const h = Math.max(1, Math.round(size.height));
    if (w !== baseW || h !== baseH) {
      const pageName = `ld-page-${index + 1}`;
      rules.push(`@page ${pageName} { size: ${w}px ${h}px; margin: 0; }`);
      rules.push(`.slide[data-slide="${slide.id}"] { page: ${pageName}; }`);
    }
  });
  return "\n    " + rules.join("\n    ");
}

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
  const effectiveFontCss = ensureDeckFontImports(deck);
  // No id: an exported file re-imported elsewhere must get its own deck.
  const payload = JSON.stringify({ ...deck, id: undefined, rawHtml: undefined, fontCss: effectiveFontCss });
  const animations = animationCss(deck);
  const pageCss = printPageCss(deck);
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
${effectiveFontCss ? `  <style>\n${effectiveFontCss.replace(/<\/style/gi, "")}\n  </style>\n` : ""}  <style>${PRESENTATION_CSS}${pageCss}${animations}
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
    const bodyNodes = parseHtmlFragment(body);
    const nonExportedNodes: HtmlNode[] = [];
    for (const node of bodyNodes) {
      const compAttr = node.attrs["data-component"] || node.attrs["data-component-type"];
      if (!compAttr) {
        nonExportedNodes.push(node);
        continue;
      }
      const tag = node.rawAttrs;
      const type = compAttr as SlideComponent["type"];
      const inner = node.innerHtml;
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
        const ws = styleValue(textStyle, "white-space");
        if (ws === "nowrap" || ws === "normal" || ws === "pre-wrap") {
          component.whiteSpace = ws;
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
    if (nonExportedNodes.length > 0) {
      const stylesheet = parseStylesheetFromHtml(html);
      const extraMarkup = `<div style="width:${slideW}px;height:${slideH}px">${nonExportedNodes.map((n) => n.outerHtml).join("\n")}</div>`;
      const extraSlide = extractApproxSlideFromDocument(extraMarkup, slides.length, stylesheet, slide.background, {}, false);
      const maxExistingBottom = slide.components.reduce((m, c) => Math.max(m, c.y + c.height), 40);
      for (const extraComp of extraSlide.components) {
        if (extraComp.type === "html" && extraComp.name === "Imported HTML") continue;
        const rawNodeStyle = nonExportedNodes.length === 1 ? (nonExportedNodes[0]?.attrs.style ?? "") : "";
        if (!/\bposition\s*:\s*(?:absolute|fixed)\b/i.test(rawNodeStyle)) {
          extraComp.y += maxExistingBottom - 20;
        }
        slide.components.push(extraComp);
      }
    }
    slides.push(slide);
  }
  if (!slides.some((slide) => slide.components.length)) return null;
  const title = unescapeHtml(html.match(/<title>([^<]+)<\/title>/i)?.[1] ?? "Imported deck");
  const mainMode = html.match(/<main\b[^>]*class="[^"]*\bdeck\b[^"]*"[^>]*\bdata-mode="(slide|free)"/i)?.[1] as "slide" | "free" | undefined;
  const firstSlide = slides[0];
  const fontCss = extractFontCssFromHtml(html);
  return {
    title,
    width: firstSlide?.width ?? SLIDE_WIDTH,
    height: firstSlide?.height ?? SLIDE_HEIGHT,
    mode: mainMode ?? "free",
    fontCss,
    slides,
    source: "user",
    updatedAt: new Date().toISOString(),
  };
}

function sectionLooksLikeSlide(sectionMarkup: string, cssMap?: Map<string, string>): boolean {
  const openTag = sectionMarkup.match(/^\s*<(?:section|div|article)\b[^>]*>/i)?.[0] ?? "";
  if (/\bdata-slide\b/i.test(openTag)) return true;
  if (/class\s*=\s*["'][^"']*\bslide\b[^"']*["']/i.test(openTag)) return true;
  let inline = attr(openTag, "style");
  if (cssMap) {
    const cls = attr(openTag, "class");
    for (const c of cls.split(/\s+/).filter(Boolean)) {
      const rule = cssMap.get(`.${c}`);
      if (rule) inline = `${rule};${inline}`;
    }
  }
  if (/\b(?:100vh|1080px|720px|1920px|540px)\b/i.test(inline)) return true;
  if (/aspect-ratio\s*:\s*16\s*\/\s*9/i.test(inline)) return true;
  return false;
}

export function isSlideDeckMarkup(html: string): boolean {
  const explicitMode = html.match(/<(?:main|body|html)\b[^>]*\bdata-mode\s*=\s*["'](slide|free)["']/i)?.[1]?.toLowerCase();
  if (explicitMode === "free") return false;
  if (explicitMode === "slide") return true;
  if (/\bdata-slide\b/i.test(html)) return true;
  if (/class\s*=\s*["'][^"']*\bslide\b[^"']*["']/i.test(html)) return true;
  if (/(?:^|[}\s])\.slide\s*[,{]/m.test(html)) return true;
  if (/@page\s*\{[^}]*size\s*:\s*(?:1920px\s+1080px|1280px\s+720px|16in\s+9in|landscape)/i.test(html)) return true;
  const sections = [...html.matchAll(/<section\b[^>]*>[\s\S]*?<\/section>/gi)].map((m) => m[0]);
  if (sections.length >= 1 && sections.every((s) => sectionLooksLikeSlide(s))) return true;
  return false;
}

const NAMED_PAGE_SIZES_PX: Record<string, { width: number; height: number }> = {
  a4: { width: 794, height: 1123 },
  a3: { width: 1123, height: 1587 },
  a5: { width: 559, height: 794 },
  letter: { width: 816, height: 1056 },
  legal: { width: 816, height: 1344 },
};

function cssLengthToPx(value: string, unit: string): number | undefined {
  const num = Number.parseFloat(value);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  switch (unit.toLowerCase()) {
    case "px": return num;
    case "mm": return num * (96 / 25.4);
    case "cm": return num * (96 / 2.54);
    case "in": return num * 96;
    case "pt": return num * (96 / 72);
    default: return undefined;
  }
}

/**
 * Detect explicit page/canvas dimensions declared in HTML via @page { size: ... }
 * or explicit width/height on html, body, .page, .sheet, .slide, or .a4.
 */
export function detectDeclaredPageSize(html: string): { width: number; height?: number } | null {
  for (const pageMatch of html.matchAll(/@page(?:\s+[a-z0-9_-]+)?\s*\{([^}]*)\}/gi)) {
    const body = pageMatch[1] ?? "";
    const sizeMatch = body.match(/(?<![-\w])size\s*:\s*([^;}\n]+)/i);
    if (!sizeMatch) continue;
    const tokens = sizeMatch[1]!.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;

    let named: { width: number; height: number } | undefined;
    let orientation: "portrait" | "landscape" | undefined;
    const lengths: number[] = [];

    for (const token of tokens) {
      if (token in NAMED_PAGE_SIZES_PX) {
        named = NAMED_PAGE_SIZES_PX[token];
      } else if (token === "landscape" || token === "portrait") {
        orientation = token;
      } else {
        const lenMatch = token.match(/^([\d.]+)(px|mm|cm|in|pt)$/i);
        if (lenMatch) {
          const converted = cssLengthToPx(lenMatch[1]!, lenMatch[2]!);
          if (converted !== undefined) lengths.push(converted);
        }
      }
    }

    if (named) {
      const w = orientation === "landscape" ? named.height : named.width;
      const h = orientation === "landscape" ? named.width : named.height;
      return { width: Math.round(w), height: Math.round(h) };
    }
    if (lengths.length >= 2) {
      const w = Math.round(lengths[0]!);
      const h = Math.round(lengths[1]!);
      if (w >= 200 && w <= 4000 && h >= 200 && h <= 6000) {
        return { width: w, height: h };
      }
    }
    if (lengths.length === 1) {
      const side = Math.round(lengths[0]!);
      if (side >= 200 && side <= 4000) {
        return { width: side, height: side };
      }
    }
  }

  const declBlocks: string[] = [];
  const styleBodies = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1] ?? "");
  const cssSource = styleBodies.length ? styleBodies.join("\n") : html;
  for (const ruleMatch of cssSource.matchAll(/(?:^|[}\s,])(?:body|html|\.page|\.sheet|\.slide|\.a4)(?:[^{]*?)\{([^}]*)\}/gim)) {
    if (ruleMatch[1]) declBlocks.push(ruleMatch[1]);
  }
  for (const inlineMatch of html.matchAll(/<(?:body|main|div|section)\b[^>]*style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const styleStr = inlineMatch[1] ?? inlineMatch[2] ?? "";
    if (styleStr) declBlocks.push(styleStr);
  }

  for (const block of declBlocks) {
    const wMatch = block.match(/(?<![-\w])width\s*:\s*([\d.]+)(px|mm|cm|in|pt)\b/i);
    if (!wMatch) continue;
    const rawW = cssLengthToPx(wMatch[1]!, wMatch[2]!);
    if (rawW === undefined) continue;
    const width = Math.round(rawW);
    if (width < 300 || width > 4000) continue;
    const hMatch = block.match(/(?<![-\w])(?:height|min-height)\s*:\s*([\d.]+)(px|mm|cm|in|pt)\b/i);
    const rawH = hMatch ? cssLengthToPx(hMatch[1]!, hMatch[2]!) : undefined;
    const height = rawH !== undefined && rawH >= 200 && rawH <= 6000 ? Math.round(rawH) : undefined;
    return height !== undefined ? { width, height } : { width };
  }

  return null;
}

export function extractFontCssFromHtml(html: string): string | undefined {
  const chunks: string[] = [];
  for (const customUrl of getCustomFontUrls()) {
    chunks.push(`@import url("${customUrl}");`);
  }
  for (const linkMatch of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = linkMatch[0];
    const rel = attr(tag, "rel").toLowerCase();
    const href = unescapeHtml(attr(tag, "href")).trim();
    if (
      rel.split(/\s+/).includes("stylesheet") &&
      href &&
      (isAllowedFontUrl(href) || /font/i.test(href))
    ) {
      const cleanedHref = href.replace(/["\\\n\r]/g, "");
      if (isAllowedFontUrl(cleanedHref)) {
        chunks.push(`@import url("${cleanedHref}");`);
      }
    }
  }
  for (const styleMatch of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    const css = styleMatch[1] ?? "";
    for (const imp of css.matchAll(/@import\s+(?:url\([^)]+\)|"[^"]+"|'[^']+')[^;]*;/gi)) {
      chunks.push(imp[0].trim());
    }
    for (const face of css.matchAll(/@font-face\s*\{[^}]*\}/gi)) {
      chunks.push(face[0].trim());
    }
  }
  return normalizeFontCssOrder(chunks.join("\n"));
}

interface HtmlNode {
  tag: string;
  attrs: Record<string, string>;
  rawAttrs: string;
  children: Array<HtmlNode | string>;
  innerHtml: string;
  outerHtml: string;
}

const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const RAW_TEXT_TAGS = new Set(["script", "style", "svg", "textarea"]);

function parseAttrsMap(rawAttrs: string): Record<string, string> {
  const map: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawAttrs)) !== null) {
    const key = m[1]!.toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    map[key] = unescapeHtml(val);
  }
  return map;
}

function parseHtmlFragment(html: string): HtmlNode[] {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, "");
  const root: HtmlNode = {
    tag: "#root",
    attrs: {},
    rawAttrs: "",
    children: [],
    innerHtml: cleaned,
    outerHtml: cleaned,
  };
  const stack: Array<{ node: HtmlNode; contentStart: number; outerStart: number }> = [
    { node: root, contentStart: 0, outerStart: 0 },
  ];

  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(cleaned)) !== null) {
    const fullTag = match[0];
    const tagName = match[1]!.toLowerCase();
    const rawAttrs = match[2] ?? "";
    const isClosing = fullTag.startsWith("</");
    const isSelfClosing = !isClosing && (VOID_HTML_TAGS.has(tagName) || /\/\s*>$/.test(fullTag));
    const current = stack[stack.length - 1]!.node;

    if (match.index > lastIndex) {
      const textSlice = cleaned.slice(lastIndex, match.index);
      if (textSlice) current.children.push(textSlice);
    }

    if (isClosing) {
      let foundIdx = -1;
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i]!.node.tag === tagName) {
          foundIdx = i;
          break;
        }
      }
      if (foundIdx !== -1) {
        while (stack.length > foundIdx) {
          const popped = stack.pop()!;
          popped.node.innerHtml = cleaned.slice(popped.contentStart, match.index);
          popped.node.outerHtml = cleaned.slice(popped.outerStart, tagRe.lastIndex);
        }
      }
      lastIndex = tagRe.lastIndex;
      continue;
    }

    const node: HtmlNode = {
      tag: tagName,
      attrs: parseAttrsMap(rawAttrs),
      rawAttrs,
      children: [],
      innerHtml: "",
      outerHtml: fullTag,
    };
    current.children.push(node);

    if (isSelfClosing) {
      lastIndex = tagRe.lastIndex;
      continue;
    }

    if (RAW_TEXT_TAGS.has(tagName)) {
      const closeRe = new RegExp(`<\\/${tagName}\\s*>`, "gi");
      closeRe.lastIndex = tagRe.lastIndex;
      const closeMatch = closeRe.exec(cleaned);
      if (closeMatch) {
        node.innerHtml = cleaned.slice(tagRe.lastIndex, closeMatch.index);
        node.outerHtml = cleaned.slice(match.index, closeRe.lastIndex);
        if (node.innerHtml) node.children.push(node.innerHtml);
        tagRe.lastIndex = closeRe.lastIndex;
        lastIndex = closeRe.lastIndex;
        continue;
      }
    }

    stack.push({
      node,
      contentStart: tagRe.lastIndex,
      outerStart: match.index,
    });
    lastIndex = tagRe.lastIndex;
  }

  if (lastIndex < cleaned.length) {
    const tail = cleaned.slice(lastIndex);
    if (tail) stack[stack.length - 1]!.node.children.push(tail);
  }

  while (stack.length > 1) {
    const popped = stack.pop()!;
    popped.node.innerHtml = cleaned.slice(popped.contentStart);
    popped.node.outerHtml = cleaned.slice(popped.outerStart);
  }

  return root.children.filter((c): c is HtmlNode => typeof c !== "string");
}

interface CssRuleEntry {
  selector: string;
  declarations: Record<string, string>;
  specificity: number;
  order: number;
}

interface ParsedStylesheet {
  vars: Record<string, string>;
  rules: CssRuleEntry[];
}

function parseCssDeclarations(block: string): Record<string, string> {
  const decls: Record<string, string> = {};
  const parts = block.split(";");
  for (const part of parts) {
    const colon = part.indexOf(":");
    if (colon === -1) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    let val = part.slice(colon + 1).trim();
    if (!prop || !val) continue;
    val = val.replace(/\s*!important\s*$/i, "").trim();
    decls[prop] = val;
  }
  return decls;
}

function resolveCssVars(value: string, vars: Record<string, string>, depth = 0): string {
  if (!value || !value.includes("var(") || depth > 6) return value;
  let result = "";
  let i = 0;
  while (i < value.length) {
    const idx = value.indexOf("var(", i);
    if (idx === -1) {
      result += value.slice(i);
      break;
    }
    result += value.slice(i, idx);
    let p = idx + 4;
    let parenDepth = 1;
    while (p < value.length && parenDepth > 0) {
      if (value[p] === "(") parenDepth++;
      else if (value[p] === ")") parenDepth--;
      p++;
    }
    const inner = value.slice(idx + 4, p - 1).trim();
    const comma = inner.indexOf(",");
    const varName = (comma === -1 ? inner : inner.slice(0, comma)).trim();
    const fallback = comma === -1 ? "" : inner.slice(comma + 1).trim();
    const resolved = vars[varName] ?? fallback;
    result += resolveCssVars(resolved, vars, depth + 1);
    i = p;
  }
  return result.trim();
}

function computeSelectorSpecificity(sel: string): number {
  let score = 0;
  const ids = sel.match(/#[a-zA-Z_-][a-zA-Z0-9_-]*/g);
  if (ids) score += ids.length * 100;
  const classes = sel.match(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g);
  if (classes) score += classes.length * 10;
  const attrs = sel.match(/\[[^\]]+\]/g);
  if (attrs) score += attrs.length * 10;
  const tags = sel
    .replace(/#[a-zA-Z_-][a-zA-Z0-9_-]*/g, " ")
    .replace(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g, " ")
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/:+[a-zA-Z-]+(?:\([^)]*\))?/g, " ")
    .trim()
    .split(/[\s>+~]+/)
    .filter((t) => t && t !== "*");
  score += tags.length;
  return score;
}

function parseStylesheetFromHtml(html: string): ParsedStylesheet {
  const vars: Record<string, string> = {};
  const rules: CssRuleEntry[] = [];
  let order = 0;

  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    let css = (match[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    css = css.replace(/@(?:keyframes|-webkit-keyframes|font-face)\b[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gi, "");
    css = css.replace(/@media\b[^{]*\{([\s\S]*?)\}\s*\}/gi, (_m, inner: string) => `${inner}}`);
    css = css.replace(/@import\b[^;]*;/gi, "");

    const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
    let rm: RegExpExecArray | null;
    while ((rm = ruleRe.exec(css)) !== null) {
      const selectorGroup = rm[1]!.trim();
      const body = rm[2]!.trim();
      if (!selectorGroup || !body) continue;
      const decls = parseCssDeclarations(body);
      for (const [k, v] of Object.entries(decls)) {
        if (k.startsWith("--")) {
          vars[k] = v;
        }
      }
      const selectors = selectorGroup.split(",").map((s) => s.trim()).filter(Boolean);
      for (const selector of selectors) {
        if (/:(?:hover|focus|active|visited|before|after|first-line|first-letter|placeholder)\b/i.test(selector)) {
          continue;
        }
        rules.push({
          selector,
          declarations: decls,
          specificity: computeSelectorSpecificity(selector),
          order: order++,
        });
      }
    }
  }

  for (const key of Object.keys(vars)) {
    vars[key] = resolveCssVars(vars[key]!, vars);
  }
  for (const rule of rules) {
    for (const [k, v] of Object.entries(rule.declarations)) {
      rule.declarations[k] = resolveCssVars(v, vars);
    }
  }

  return { vars, rules };
}

function getNodeClasses(node: HtmlNode): string[] {
  const cls = node.attrs.class ?? "";
  return cls ? cls.split(/\s+/).filter(Boolean) : [];
}

function matchesSimpleSelector(node: HtmlNode, simple: string): boolean {
  let s = simple.trim();
  if (!s) return false;
  s = s.replace(/:(?:root|first-child|last-child|nth-child\([^)]*\)|nth-of-type\([^)]*\)|not\([^)]*\))/gi, "").trim();
  if (!s || s === "*") return true;
  if (simple.trim() === ":root") return node.tag === "html" || node.tag === ":root";

  const attrMatches = [...s.matchAll(/\[([a-zA-Z0-9_-]+)(?:([~|^$*]?=)["']?([^\]"']*)["']?)?\]/g)];
  for (const am of attrMatches) {
    const attrName = am[1]!.toLowerCase();
    const op = am[2];
    const expected = am[3] ?? "";
    const actual = node.attrs[attrName];
    if (actual === undefined) return false;
    if (op === "=" && actual !== expected) return false;
    if (op === "*=" && !actual.includes(expected)) return false;
    if (op === "^=" && !actual.startsWith(expected)) return false;
    if (op === "$=" && !actual.endsWith(expected)) return false;
    if (op === "~=" && !actual.split(/\s+/).includes(expected)) return false;
  }
  s = s.replace(/\[[^\]]+\]/g, "");

  const idMatches = [...s.matchAll(/#([a-zA-Z0-9_-]+)/g)];
  for (const im of idMatches) {
    if ((node.attrs.id ?? "") !== im[1]) return false;
  }
  s = s.replace(/#[a-zA-Z0-9_-]+/g, "");

  const classMatches = [...s.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
  if (classMatches.length) {
    const nodeClasses = getNodeClasses(node);
    for (const cm of classMatches) {
      if (!nodeClasses.includes(cm[1]!)) return false;
    }
  }
  s = s.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();

  if (s && s !== "*" && s.toLowerCase() !== node.tag) {
    return false;
  }
  return true;
}

function matchesCompoundSelector(node: HtmlNode, ancestors: HtmlNode[], selector: string): boolean {
  const normalized = selector.replace(/\s*>\s*/g, " > ").replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  const tokens = normalized.split(" ");
  const parts: Array<{ part: string; combinator: " " | ">" }> = [];
  let nextComb: " " | ">" = " ";
  for (const tok of tokens) {
    if (tok === ">") {
      nextComb = ">";
    } else if (tok === "+" || tok === "~") {
      return false;
    } else {
      parts.push({ part: tok, combinator: nextComb });
      nextComb = " ";
    }
  }
  if (!parts.length) return false;
  if (!matchesSimpleSelector(node, parts[parts.length - 1]!.part)) return false;

  let ancIdx = ancestors.length - 1;
  for (let i = parts.length - 2; i >= 0; i--) {
    const target = parts[i]!.part;
    const comb = parts[i + 1]!.combinator;
    if (comb === ">") {
      if (ancIdx < 0 || !matchesSimpleSelector(ancestors[ancIdx]!, target)) return false;
      ancIdx--;
    } else {
      let found = false;
      while (ancIdx >= 0) {
        if (matchesSimpleSelector(ancestors[ancIdx]!, target)) {
          found = true;
          ancIdx--;
          break;
        }
        ancIdx--;
      }
      if (!found) return false;
    }
  }
  return true;
}

const INHERITED_CSS_PROPS = new Set([
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-transform",
]);

function expandShorthandDecls(decls: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(decls)) {
    out[k] = v;
    if (k === "inset") {
      const parts = v.trim().split(/\s+/);
      if (parts.length === 1) {
        out.top ??= parts[0]!;
        out.right ??= parts[0]!;
        out.bottom ??= parts[0]!;
        out.left ??= parts[0]!;
      } else if (parts.length === 2) {
        out.top ??= parts[0]!;
        out.bottom ??= parts[0]!;
        out.right ??= parts[1]!;
        out.left ??= parts[1]!;
      } else if (parts.length === 4) {
        out.top ??= parts[0]!;
        out.right ??= parts[1]!;
        out.bottom ??= parts[2]!;
        out.left ??= parts[3]!;
      }
    }
    if (k === "background-color" && !out.background) {
      out.background = v;
    }
    if (k === "background-image" && /gradient\(/i.test(v)) {
      out.background = v;
    }
  }
  return out;
}

function computeNodeStyle(
  node: HtmlNode,
  ancestors: HtmlNode[],
  parentStyle: Record<string, string>,
  stylesheet: ParsedStylesheet,
): Record<string, string> {
  const computed: Record<string, string> = {};
  for (const prop of INHERITED_CSS_PROPS) {
    if (parentStyle[prop] !== undefined) {
      computed[prop] = parentStyle[prop]!;
    }
  }

  const matched: CssRuleEntry[] = [];
  for (const rule of stylesheet.rules) {
    if (matchesCompoundSelector(node, ancestors, rule.selector)) {
      matched.push(rule);
    }
  }
  matched.sort((a, b) => (a.specificity !== b.specificity ? a.specificity - b.specificity : a.order - b.order));

  for (const rule of matched) {
    const expanded = expandShorthandDecls(rule.declarations);
    for (const [k, v] of Object.entries(expanded)) {
      computed[k] = v;
    }
  }

  if (node.attrs.style) {
    const inlineDecls = parseCssDeclarations(node.attrs.style);
    for (const [k, v] of Object.entries(inlineDecls)) {
      inlineDecls[k] = resolveCssVars(v, stylesheet.vars);
    }
    const expandedInline = expandShorthandDecls(inlineDecls);
    for (const [k, v] of Object.entries(expandedInline)) {
      computed[k] = v;
    }
  }

  for (const [k, v] of Object.entries(computed)) {
    if (v.startsWith("--")) continue;
    if (v === "inherit" && parentStyle[k]) {
      computed[k] = parentStyle[k]!;
    }
  }

  return computed;
}

function parseLengthPx(
  val: string | undefined,
  axisSize: number,
  fontSize = 16,
  rootFontSize = 16,
): number | undefined {
  if (!val) return undefined;
  const trimmed = val.trim().toLowerCase();
  if (!trimmed || trimmed === "auto" || trimmed === "none" || trimmed === "normal" || trimmed === "initial") {
    return undefined;
  }
  const calcMatch = trimmed.match(/^calc\(\s*100%\s*([+-])\s*([\d.]+)px\s*\)$/);
  if (calcMatch) {
    const delta = Number(calcMatch[2]);
    return calcMatch[1] === "-" ? axisSize - delta : axisSize + delta;
  }
  if (trimmed.endsWith("%")) {
    const pct = Number.parseFloat(trimmed);
    return Number.isFinite(pct) ? (pct / 100) * axisSize : undefined;
  }
  if (trimmed.endsWith("rem")) {
    const rem = Number.parseFloat(trimmed);
    return Number.isFinite(rem) ? rem * rootFontSize : undefined;
  }
  if (trimmed.endsWith("em")) {
    const em = Number.parseFloat(trimmed);
    return Number.isFinite(em) ? em * fontSize : undefined;
  }
  if (trimmed.endsWith("vw")) {
    const vw = Number.parseFloat(trimmed);
    return Number.isFinite(vw) ? (vw / 100) * axisSize : undefined;
  }
  if (trimmed.endsWith("vh")) {
    const vh = Number.parseFloat(trimmed);
    return Number.isFinite(vh) ? (vh / 100) * axisSize : undefined;
  }
  if (trimmed.endsWith("pt")) {
    const pt = Number.parseFloat(trimmed);
    return Number.isFinite(pt) ? pt * (96 / 72) : undefined;
  }
  if (trimmed.endsWith("mm")) {
    const mm = Number.parseFloat(trimmed);
    return Number.isFinite(mm) ? mm * (96 / 25.4) : undefined;
  }
  if (trimmed.endsWith("cm")) {
    const cm = Number.parseFloat(trimmed);
    return Number.isFinite(cm) ? cm * (96 / 2.54) : undefined;
  }
  if (/^-?[\d.]+in$/.test(trimmed)) {
    const inches = Number.parseFloat(trimmed);
    return Number.isFinite(inches) ? inches * 96 : undefined;
  }
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function parseBoxSidesPx(
  style: Record<string, string>,
  prefix: "padding" | "margin",
  axisSize: number,
  fontSize: number,
): { top: number; right: number; bottom: number; left: number } {
  let top = 0;
  let right = 0;
  let bottom = 0;
  let left = 0;
  const raw = style[prefix];
  if (raw) {
    const parts = raw.trim().split(/\s+/).map((p) => parseLengthPx(p, axisSize, fontSize) ?? 0);
    if (parts.length === 1) {
      top = right = bottom = left = parts[0]!;
    } else if (parts.length === 2) {
      top = bottom = parts[0]!;
      right = left = parts[1]!;
    } else if (parts.length === 3) {
      top = parts[0]!;
      right = left = parts[1]!;
      bottom = parts[2]!;
    } else if (parts.length >= 4) {
      top = parts[0]!;
      right = parts[1]!;
      bottom = parts[2]!;
      left = parts[3]!;
    }
  }
  if (style[`${prefix}-top`]) top = parseLengthPx(style[`${prefix}-top`], axisSize, fontSize) ?? top;
  if (style[`${prefix}-right`]) right = parseLengthPx(style[`${prefix}-right`], axisSize, fontSize) ?? right;
  if (style[`${prefix}-bottom`]) bottom = parseLengthPx(style[`${prefix}-bottom`], axisSize, fontSize) ?? bottom;
  if (style[`${prefix}-left`]) left = parseLengthPx(style[`${prefix}-left`], axisSize, fontSize) ?? left;
  return { top, right, bottom, left };
}

function extractBackgroundString(style: Record<string, string>): string | undefined {
  const bgImg = style["background-image"];
  if (bgImg && /gradient\(/i.test(bgImg)) {
    return bgImg;
  }
  const bg = style.background || style["background-color"];
  if (!bg) return undefined;
  const trimmed = bg.trim();
  if (!trimmed || trimmed === "none" || trimmed === "transparent" || trimmed === "rgba(0, 0, 0, 0)" || trimmed === "rgba(0,0,0,0)") {
    return undefined;
  }
  if (/gradient\(/i.test(trimmed)) {
    return trimmed;
  }
  const colorToken = trimmed.match(/^(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\)|[a-zA-Z]+)/)?.[1];
  if (colorToken) {
    if (colorToken.toLowerCase() === "transparent" || colorToken.toLowerCase() === "none") return undefined;
    return colorToken;
  }
  return trimmed;
}

function extractBorderString(style: Record<string, string>): string | undefined {
  for (const key of ["border", "border-left", "border-top", "border-bottom", "border-right"]) {
    const val = style[key];
    if (val && val !== "none" && val !== "0" && !/^0(?:px)?\b/.test(val.trim())) {
      const parsed = parseBorder(val);
      if (parsed.width > 0 && parsed.style !== "none") {
        return `${parsed.width}px ${parsed.style} ${parsed.color}`;
      }
    }
  }
  if (style["border-width"] && style["border-color"]) {
    const w = parseLengthPx(style["border-width"], 0) ?? 0;
    if (w > 0) {
      const st = style["border-style"] || "solid";
      if (st !== "none") {
        return `${w}px ${st} ${cssColorValue(style["border-color"])}`;
      }
    }
  }
  return undefined;
}

function stripTags(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

const INLINE_FORMATTING_TAGS = new Set([
  "strong", "b", "em", "i", "u", "s", "mark", "small", "sub", "sup", "code", "a", "span", "br", "kbd", "abbr", "time",
]);

function findSlideNodesInTree(nodes: HtmlNode[], stylesheet: ParsedStylesheet, ancestors: HtmlNode[] = []): HtmlNode[] {
  const results: HtmlNode[] = [];
  for (const node of nodes) {
    if (node.tag === "style" || node.tag === "script" || node.tag === "head" || node.tag === "meta" || node.tag === "link" || node.tag === "title") {
      continue;
    }
    const classes = getNodeClasses(node);
    const isSlide =
      classes.includes("slide") ||
      node.attrs["data-slide"] !== undefined ||
      (node.tag === "section" && sectionLooksLikeSlide(node.outerHtml));
    if (isSlide) {
      results.push(node);
      continue;
    }
    const childSlides = findSlideNodesInTree(
      node.children.filter((c): c is HtmlNode => typeof c !== "string"),
      stylesheet,
      [...ancestors, node],
    );
    if (childSlides.length) {
      results.push(...childSlides);
    }
  }
  return results;
}

function splitSlideMarkup(html: string): string[] {
  const stylesheet = parseStylesheetFromHtml(html);
  const tree = parseHtmlFragment(html);
  const slideNodes = findSlideNodesInTree(tree, stylesheet);
  if (slideNodes.length > 0) {
    return slideNodes.map((n) => n.outerHtml);
  }
  return [html];
}

const DEFAULT_TAG_FONT_SIZE: Record<string, number> = {
  h1: 52,
  h2: 36,
  h3: 26,
  h4: 20,
  h5: 18,
  h6: 16,
  p: 18,
  li: 18,
  blockquote: 20,
  th: 15,
  td: 15,
  button: 16,
  label: 14,
  span: 16,
  div: 16,
};

const DEFAULT_TAG_FONT_WEIGHT: Record<string, number> = {
  h1: 700,
  h2: 700,
  h3: 600,
  h4: 600,
  h5: 600,
  h6: 600,
  th: 700,
  strong: 700,
  b: 700,
  button: 600,
};

function isLeafTextContainer(node: HtmlNode): boolean {
  if (node.tag === "svg" || node.tag === "table" || node.tag === "img" || node.tag === "hr" || node.tag === "input" || node.tag === "textarea") {
    return false;
  }
  const elChildren = node.children.filter((c): c is HtmlNode => typeof c !== "string");
  if (elChildren.length === 0) {
    return stripTags(node.innerHtml).length > 0;
  }
  return elChildren.every((child) => INLINE_FORMATTING_TAGS.has(child.tag) && isLeafTextContainer(child));
}

function estimateTextBlockHeight(text: string, fontSize: number, lineHeightRatio: number, width: number): number {
  const safeWidth = Math.max(80, width);
  const avgCharWidth = fontSize * 0.54;
  const charsPerLine = Math.max(4, Math.floor(safeWidth / avgCharWidth));
  const explicitLines = text.split("\n");
  let totalLines = 0;
  for (const line of explicitLines) {
    const len = line.trim().length;
    totalLines += Math.max(1, Math.ceil(len / charsPerLine));
  }
  return Math.max(Math.round(fontSize * lineHeightRatio + 8), Math.round(totalLines * fontSize * lineHeightRatio + 8));
}

function parseGridTemplateTracks(template: string | undefined, availableWidth: number, childCount: number, gap: number): number {
  if (!template) return Math.max(1, Math.min(childCount || 1, 4));
  const repeatNum = template.match(/repeat\(\s*(\d+)\s*,/i);
  if (repeatNum) return Math.max(1, Number(repeatNum[1]));
  const autoFit = template.match(/repeat\(\s*auto-(?:fit|fill)\s*,\s*minmax\(\s*([\d.]+)px/i);
  if (autoFit) {
    const minW = Math.max(60, Number(autoFit[1]));
    return Math.max(1, Math.floor((availableWidth + gap) / (minW + gap)));
  }
  const tokens = template
    .replace(/\([^)]*\)/g, "1fr")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length >= 1) return tokens.length;
  return 1;
}

interface LayoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function formatListNumber(n: number, styleType: string): string {
  const lower = styleType.toLowerCase();
  if (lower === "decimal-leading-zero") {
    return (n >= 0 && n < 10 ? "0" : "") + n + ". ";
  }
  if (lower === "lower-alpha" || lower === "lower-latin" || lower === "upper-alpha" || lower === "upper-latin") {
    if (n <= 0) return n + ". ";
    let num = n;
    let out = "";
    while (num > 0) {
      num--;
      out = String.fromCharCode(97 + (num % 26)) + out;
      num = Math.floor(num / 26);
    }
    return (lower.startsWith("upper") ? out.toUpperCase() : out) + ". ";
  }
  if (lower === "lower-roman" || lower === "upper-roman") {
    if (n <= 0 || n >= 4000) return n + ". ";
    const vals = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1];
    const syms = ["m", "cm", "d", "cd", "c", "xc", "l", "xl", "x", "ix", "v", "iv", "i"];
    let num = n;
    let out = "";
    for (let i = 0; i < vals.length; i++) {
      while (num >= vals[i]!) {
        out += syms[i]!;
        num -= vals[i]!;
      }
    }
    return (lower.startsWith("upper") ? out.toUpperCase() : out) + ". ";
  }
  return n + ". ";
}

function approxListMarker(node: HtmlNode, ancestors: HtmlNode[], style: Record<string, string>): string | undefined {
  if (node.tag !== "li") return undefined;
  const listStyleType = (style["list-style-type"] || "").trim().toLowerCase();
  const listStyle = (style["list-style"] || "").trim().toLowerCase();
  if (listStyleType === "none" || listStyle === "none" || /\bnone\b/.test(listStyle)) return undefined;
  const parent = ancestors[ancestors.length - 1];
  if (!parent || (parent.tag !== "ul" && parent.tag !== "ol")) return undefined;
  if (listStyleType === "circle") return "\u25e6 ";
  if (listStyleType === "square") return "\u25aa ";
  if (listStyleType === "disc") return "\u2022 ";
  if (parent.tag === "ol" || /decimal|alpha|latin|roman/.test(listStyleType)) {
    const liSiblings = parent.children.filter((c): c is HtmlNode => typeof c !== "string" && c.tag === "li");
    const reversed = "reversed" in parent.attrs;
    const startAttr = Number.parseInt(parent.attrs.start ?? "", 10);
    let current = Number.isFinite(startAttr) ? startAttr : reversed ? liSiblings.length : 1;
    for (const sib of liSiblings) {
      const valAttr = Number.parseInt(sib.attrs.value ?? "", 10);
      if (Number.isFinite(valAttr)) current = valAttr;
      if (sib === node) {
        return formatListNumber(current, listStyleType || "decimal");
      }
      current += reversed ? -1 : 1;
    }
    return "1. ";
  }
  return "\u2022 ";
}

const EXISTING_MARKER_RE = /^(?:[\u2022\u25e6\u25aa\u25ab\u25b8\u25b9\u25ba\u2013\u2014\-*]|\d+[.)]|[a-zA-Z][.)]|[ivxlcdmIVXLCDM]+\.)\s/;

function extractApproxSlideFromDocument(
  slideHtml: string,
  index: number,
  stylesheet: ParsedStylesheet,
  docBackground?: string,
  docInheritedStyle: Record<string, string> = {},
  isSlideMode = false,
  declaredPageSize?: { width: number; height?: number } | null,
): Slide {
  const defaultSlideW = isSlideMode ? SLIDE_WIDTH : (declaredPageSize?.width ?? 1280);
  const defaultSlideH = isSlideMode ? SLIDE_HEIGHT : (declaredPageSize?.height ?? SLIDE_HEIGHT);
  const parsedNodes = parseHtmlFragment(slideHtml);

  let slideNode: HtmlNode | undefined = parsedNodes.find(
    (n) => n.tag !== "style" && n.tag !== "script" && n.tag !== "link" && n.tag !== "meta" && n.tag !== "title",
  );
  if (slideNode && slideNode.tag === "html") {
    const bodyNode = slideNode.children.find((c): c is HtmlNode => typeof c !== "string" && c.tag === "body");
    if (bodyNode) slideNode = bodyNode;
  }

  const rootAncestors: HtmlNode[] = [{ tag: "html", attrs: {}, rawAttrs: "", children: [], innerHtml: "", outerHtml: "" }];
  const rootStyle = slideNode
    ? computeNodeStyle(slideNode, rootAncestors, docInheritedStyle, stylesheet)
    : { ...docInheritedStyle };

  const rawSlideW = parseLengthPx(rootStyle.width, defaultSlideW) ?? defaultSlideW;
  const rawSlideH = parseLengthPx(rootStyle.height || rootStyle["min-height"], defaultSlideH) ?? defaultSlideH;
  const targetSlideW = isSlideMode ? SLIDE_WIDTH : rawSlideW;
  const targetSlideH = isSlideMode ? SLIDE_HEIGHT : rawSlideH;
  const scaleX = isSlideMode && rawSlideW > 0 ? SLIDE_WIDTH / rawSlideW : 1;
  const scaleY = isSlideMode && rawSlideH > 0 ? SLIDE_HEIGHT / rawSlideH : 1;

  const slideBg = extractBackgroundString(rootStyle) || docBackground || "#ffffff";
  const slide: Slide = {
    id: slideNode?.attrs["data-slide"] || slideNode?.attrs.id || uid("slide"),
    name: slideNode?.attrs["data-name"] || `Slide ${index + 1}`,
    background: slideBg,
    width: targetSlideW !== SLIDE_WIDTH ? Math.round(targetSlideW) : undefined,
    height: targetSlideH !== SLIDE_HEIGHT ? Math.round(targetSlideH) : undefined,
    components: [],
  };

  const scaleComp = (comp: SlideComponent): SlideComponent => {
    if (scaleX === 1 && scaleY === 1) return comp;
    comp.x = Math.round(comp.x * scaleX);
    comp.y = Math.round(comp.y * scaleY);
    comp.width = Math.max(12, Math.round(comp.width * scaleX));
    comp.height = Math.max(4, Math.round(comp.height * scaleY));
    if (comp.fontSize) comp.fontSize = Math.max(9, Math.round(comp.fontSize * Math.min(scaleX, scaleY)));
    if (comp.padding) comp.padding = Math.round(comp.padding * Math.min(scaleX, scaleY));
    if (comp.borderRadius) comp.borderRadius = Math.round(comp.borderRadius * Math.min(scaleX, scaleY));
    return comp;
  };

  const pushComp = (comp: SlideComponent) => {
    slide.components.push(scaleComp(comp));
  };

  const emitTextComponent = (
    node: HtmlNode,
    style: Record<string, string>,
    box: LayoutBox,
    groupId?: string,
    nameHint?: string,
    listMarker?: string,
  ): number => {
    let workingInnerHtml = node.innerHtml;
    let workingBox = { ...box };
    let hadLeadingBadge = false;

    const firstElChild = node.children.find((c): c is HtmlNode => typeof c !== "string");
    const leadingSpanMatch = workingInnerHtml.match(
      /^\s*<span\b([^>]*)>([\s\S]*?)<\/span>\s*/i,
    );
    if (leadingSpanMatch && firstElChild && firstElChild.tag === "span") {
      const spanStyle = computeNodeStyle(firstElChild, [...rootAncestors, node], style, stylesheet);
      const spanClasses = getNodeClasses(firstElChild).join(" ");
      const spanBg = extractBackgroundString(spanStyle);
      const spanBorder = extractBorderString(spanStyle);
      const isBadgeSpan =
        /\b(?:badge|tag|pill|chip|status|label)\b/i.test(spanClasses) ||
        Boolean(spanBg || spanBorder);
      const badgeText = stripTags(leadingSpanMatch[2] ?? "");
      const remainingText = stripTags(workingInnerHtml.slice(leadingSpanMatch[0].length));
      if (isBadgeSpan && badgeText && remainingText) {
        const badgeFs = Math.round(parseLengthPx(spanStyle["font-size"], 12, 12) ?? 12);
        const badgeW = Math.round(
          parseLengthPx(spanStyle.width, workingBox.width, badgeFs) ?? Math.max(64, badgeText.length * 10 + 20),
        );
        const badgeH = Math.round(parseLengthPx(spanStyle.height, 28, badgeFs) ?? 28);
        const badgeRadius = Math.round(parseLengthPx(spanStyle["border-radius"], badgeW, badgeFs) ?? 6);
        pushComp({
          id: uid("container"),
          type: "container",
          name: getNodeClasses(firstElChild)[0] || "Badge",
          x: Math.round(workingBox.x),
          y: Math.round(workingBox.y),
          width: badgeW,
          height: badgeH,
          opacity: 1,
          background: spanBg || "#fef3c7",
          borderRadius: badgeRadius,
          border: spanBorder,
          groupId,
        });
        pushComp({
          id: uid("text"),
          type: "text",
          name: badgeText,
          x: Math.round(workingBox.x + 8),
          y: Math.round(workingBox.y + 4),
          width: Math.max(24, badgeW - 8),
          height: badgeH,
          opacity: 1,
          text: badgeText,
          fontSize: badgeFs,
          fontWeight: Number(spanStyle["font-weight"]) || 700,
          fontFamily: spanStyle["font-family"] || "Inter, system-ui, sans-serif",
          color: spanStyle.color ? cssColorValue(spanStyle.color) : "#92400e",
          textAlign: "left",
          lineHeight: 1.2,
          groupId,
        });
        workingBox = {
          ...workingBox,
          x: workingBox.x + badgeW + 16,
          width: Math.max(80, workingBox.width - badgeW - 16),
        };
        workingInnerHtml = workingInnerHtml.slice(leadingSpanMatch[0].length);
        hadLeadingBadge = true;
      }
    }

    const rawText = stripTags(workingInnerHtml);
    if (!rawText) return 0;

    let text = rawText;
    if (style["text-transform"] === "uppercase") text = text.toUpperCase();
    else if (style["text-transform"] === "lowercase") text = text.toLowerCase();

    const defaultFs = DEFAULT_TAG_FONT_SIZE[node.tag] ?? 16;
    const fontSize = Math.round(parseLengthPx(style["font-size"], defaultFs, defaultFs) ?? defaultFs);
    const rawFw = style["font-weight"];
    let fontWeight = DEFAULT_TAG_FONT_WEIGHT[node.tag] ?? 400;
    if (rawFw) {
      if (rawFw === "bold" || rawFw === "bolder") fontWeight = 700;
      else if (rawFw === "normal" || rawFw === "lighter") fontWeight = 400;
      else if (Number.isFinite(Number(rawFw))) fontWeight = Number(rawFw);
    }
    const color = style.color ? cssColorValue(style.color) : "#0f172a";
    const textAlign = (style["text-align"] as TextAlign) || "left";
    const fontStyle = style["font-style"] === "italic" ? "italic" : undefined;
    const textDecoration = style["text-decoration"] && style["text-decoration"] !== "none" ? style["text-decoration"] : undefined;
    const fontFamily = style["font-family"] || undefined;

    let lineHeight = 1.3;
    if (style["line-height"]) {
      const lhRaw = style["line-height"].trim();
      if (lhRaw.endsWith("px") || lhRaw.endsWith("rem") || lhRaw.endsWith("em") || lhRaw.endsWith("%")) {
        const lhPx = parseLengthPx(lhRaw, fontSize, fontSize);
        if (lhPx && fontSize > 0) lineHeight = Number((lhPx / fontSize).toFixed(2));
      } else if (Number.isFinite(Number(lhRaw)) && Number(lhRaw) > 0) {
        lineHeight = Number(lhRaw);
      }
    }

    let letterSpacing: number | undefined;
    if (style["letter-spacing"] && style["letter-spacing"] !== "normal") {
      letterSpacing = parseLengthPx(style["letter-spacing"], fontSize, fontSize);
    }

    const bg = extractBackgroundString(style);
    const borderStr = extractBorderString(style);
    const parsedBorder = borderStr ? parseBorder(borderStr) : undefined;
    const radius = parseLengthPx(style["border-radius"], workingBox.width, fontSize);
    const padSides = parseBoxSidesPx(style, "padding", workingBox.width, fontSize);
    const padVal = Math.round(Math.max(padSides.top, padSides.right, padSides.bottom, padSides.left));

    const explicitW = parseLengthPx(style.width, workingBox.width, fontSize);
    const isInlinePill =
      style.display === "inline-block" ||
      style.display === "inline-flex" ||
      node.tag === "span" ||
      node.tag === "button" ||
      node.tag === "label";
    let compW = explicitW ?? workingBox.width;
    if (!explicitW && isInlinePill && (bg || borderStr)) {
      compW = Math.min(workingBox.width, Math.max(64, Math.round(text.length * fontSize * 0.62 + padSides.left + padSides.right + 20)));
    }
    const estH = estimateTextBlockHeight(
      text,
      fontSize,
      lineHeight,
      Math.max(60, compW - padSides.left - padSides.right),
    ) + padSides.top + padSides.bottom;
    const explicitH = parseLengthPx(style.height, workingBox.height, fontSize);
    const compH = Math.max(20, Math.round(explicitH ?? estH));

    let inlineHtml: string | undefined;
    if (/<(?:strong|b|em|i|u|s|mark|small|sub|sup|code|a|span|br)\b/i.test(workingInnerHtml)) {
      inlineHtml = sanitizeExportInlineHtml(workingInnerHtml.trim());
    }
    if (listMarker && !hadLeadingBadge && !EXISTING_MARKER_RE.test(text)) {
      text = listMarker + text;
      if (inlineHtml) {
        inlineHtml = escapeHtml(listMarker) + inlineHtml;
      }
    }

    pushComp({
      id: node.attrs.id || uid("text"),
      type: "text",
      name: nameHint || (node.tag.startsWith("h") ? `Heading (${node.tag.toUpperCase()})` : text.slice(0, 28)),
      x: Math.round(workingBox.x),
      y: Math.round(workingBox.y),
      width: Math.max(28, Math.round(compW)),
      height: compH,
      opacity: style.opacity ? Number(style.opacity) || 1 : 1,
      text,
      html: inlineHtml,
      fontSize,
      fontWeight,
      fontFamily,
      fontStyle,
      textDecoration,
      color,
      textAlign,
      lineHeight,
      letterSpacing,
      background: bg,
      borderRadius: radius && radius > 0 ? Math.round(radius) : undefined,
      border: borderStr,
      borderWidth: parsedBorder && parsedBorder.width > 0 ? parsedBorder.width : undefined,
      borderStyle: parsedBorder && parsedBorder.width > 0 ? parsedBorder.style : undefined,
      borderColor: parsedBorder && parsedBorder.width > 0 ? parsedBorder.color : undefined,
      padding: padVal > 0 ? padVal : undefined,
      boxShadow: style["box-shadow"] && style["box-shadow"] !== "none" ? style["box-shadow"] : undefined,
      groupId,
    });
    return compH;
  };

  const emitTableComponent = (
    tableNode: HtmlNode,
    tableStyle: Record<string, string>,
    ancestors: HtmlNode[],
    box: LayoutBox,
  ): number => {
    const rows: Array<Array<{ node: HtmlNode; style: Record<string, string>; isHeader: boolean }>> = [];
    const collectRows = (container: HtmlNode, anc: HtmlNode[], parentSt: Record<string, string>) => {
      for (const child of container.children) {
        if (typeof child === "string") continue;
        const st = computeNodeStyle(child, anc, parentSt, stylesheet);
        if (child.tag === "tr") {
          const cells: Array<{ node: HtmlNode; style: Record<string, string>; isHeader: boolean }> = [];
          for (const cell of child.children) {
            if (typeof cell === "string") continue;
            if (cell.tag === "th" || cell.tag === "td") {
              const cellSt = computeNodeStyle(cell, [...anc, child], st, stylesheet);
              cells.push({ node: cell, style: cellSt, isHeader: cell.tag === "th" || container.tag === "thead" });
            }
          }
          if (cells.length) rows.push(cells);
        } else if (child.tag === "thead" || child.tag === "tbody" || child.tag === "tfoot") {
          collectRows(child, [...anc, child], st);
        }
      }
    };
    collectRows(tableNode, [...ancestors, tableNode], tableStyle);
    if (!rows.length) return 0;

    const colCount = Math.max(1, ...rows.map((r) => r.length));
    const tableW = parseLengthPx(tableStyle.width, box.width) ?? box.width;
    const colW = Math.max(60, Math.floor(tableW / colCount));
    const tableGroupId = uid("grp-table");
    let curY = box.y;

    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = rows[rIdx]!;
      let rowH = 42;
      for (const cell of row) {
        const txt = stripTags(cell.node.innerHtml);
        const fs = Math.round(parseLengthPx(cell.style["font-size"], 14, 14) ?? 14);
        const h = estimateTextBlockHeight(txt, fs, 1.3, colW - 20) + 16;
        if (h > rowH) rowH = h;
      }
      for (let cIdx = 0; cIdx < row.length; cIdx++) {
        const cell = row[cIdx]!;
        const txt = stripTags(cell.node.innerHtml);
        const fs = Math.round(parseLengthPx(cell.style["font-size"], 14, 14) ?? 14);
        const bg = extractBackgroundString(cell.style) || (cell.isHeader ? "#f1f5f9" : rIdx % 2 === 1 ? "#f8fafc" : "#ffffff");
        const borderStr = extractBorderString(cell.style) || "1px solid #e2e8f0";
        const parsedBorder = parseBorder(borderStr);
        pushComp({
          id: uid("text"),
          type: "text",
          name: `Cell R${rIdx + 1}C${cIdx + 1}`,
          x: Math.round(box.x + cIdx * colW),
          y: Math.round(curY),
          width: colW,
          height: rowH,
          opacity: 1,
          text: txt,
          fontSize: fs,
          fontWeight: cell.isHeader ? 700 : Number(cell.style["font-weight"]) || 400,
          fontFamily: cell.style["font-family"] || tableStyle["font-family"] || undefined,
          color: cell.style.color ? cssColorValue(cell.style.color) : "#0f172a",
          textAlign: (cell.style["text-align"] as TextAlign) || "left",
          background: bg,
          border: borderStr,
          borderWidth: parsedBorder.width || 1,
          borderStyle: parsedBorder.style || "solid",
          borderColor: parsedBorder.color || "#e2e8f0",
          padding: 10,
          groupId: tableGroupId,
        });
      }
      curY += rowH;
    }

    pushComp({
      id: uid("container"),
      type: "container",
      name: `Table (${rows.length}×${colCount})`,
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.round(colW * colCount),
      height: Math.round(curY - box.y),
      opacity: 1,
      border: extractBorderString(tableStyle) || "1px solid #cbd5e1",
      borderWidth: 1,
      borderStyle: "solid",
      borderColor: "#cbd5e1",
      borderRadius: parseLengthPx(tableStyle["border-radius"], tableW) ?? 8,
      groupId: tableGroupId,
    });
    return curY - box.y;
  };

  const resolveAbsoluteBox = (
    style: Record<string, string>,
    container: LayoutBox,
    fontSize: number,
  ): LayoutBox => {
    const leftPx = parseLengthPx(style.left, container.width, fontSize);
    const rightPx = parseLengthPx(style.right, container.width, fontSize);
    const topPx = parseLengthPx(style.top, container.height, fontSize);
    const bottomPx = parseLengthPx(style.bottom, container.height, fontSize);
    let w = parseLengthPx(style.width, container.width, fontSize);
    let h = parseLengthPx(style.height || style["min-height"], container.height, fontSize);

    if (w === undefined) {
      if (leftPx !== undefined && rightPx !== undefined) {
        w = Math.max(24, container.width - leftPx - rightPx);
      } else {
        w = Math.max(120, container.width - (leftPx ?? 0) - 48);
      }
    }
    if (h === undefined) {
      if (topPx !== undefined && bottomPx !== undefined) {
        h = Math.max(16, container.height - topPx - bottomPx);
      } else {
        h = 64;
      }
    }

    let x = container.x + (leftPx ?? 0);
    if (leftPx === undefined && rightPx !== undefined) {
      x = container.x + container.width - rightPx - w;
    }
    let y = container.y + (topPx ?? 0);
    if (topPx === undefined && bottomPx !== undefined) {
      y = container.y + container.height - bottomPx - h;
    }

    return { x, y, width: w, height: h };
  };

  const walkNode = (
    node: HtmlNode,
    ancestors: HtmlNode[],
    parentStyle: Record<string, string>,
    flowBox: LayoutBox,
    posContainer: LayoutBox,
    inheritedGroupId?: string,
  ): number => {
    if (
      node.tag === "style" ||
      node.tag === "script" ||
      node.tag === "head" ||
      node.tag === "meta" ||
      node.tag === "link" ||
      node.tag === "title" ||
      node.tag === "defs"
    ) {
      return 0;
    }

    const style = computeNodeStyle(node, ancestors, parentStyle, stylesheet);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return 0;
    }

    const fs = parseLengthPx(style["font-size"], 16, 16) ?? 16;
    const isAbs = style.position === "absolute" || style.position === "fixed";
    const margins = parseBoxSidesPx(style, "margin", flowBox.width, fs);
    const paddings = parseBoxSidesPx(style, "padding", flowBox.width, fs);

    let box: LayoutBox;
    if (isAbs) {
      box = resolveAbsoluteBox(style, posContainer, fs);
    } else {
      const explicitW = parseLengthPx(style.width, flowBox.width, fs);
      const maxW = parseLengthPx(style["max-width"], flowBox.width, fs);
      let w = explicitW ?? Math.max(40, flowBox.width - margins.left - margins.right);
      if (maxW !== undefined && w > maxW) w = maxW;
      let x = flowBox.x + margins.left;
      if (style.margin && /\bauto\b/i.test(style.margin) && w < flowBox.width) {
        x = flowBox.x + Math.round((flowBox.width - w) / 2);
      }
      const explicitH = parseLengthPx(style.height || style["min-height"], flowBox.height, fs);
      box = {
        x,
        y: flowBox.y + margins.top,
        width: w,
        height: explicitH ?? flowBox.height,
      };
    }

    if (node.tag === "hr") {
      const bg = extractBackgroundString(style) || style["border-color"] || "#cbd5e1";
      pushComp({
        id: node.attrs.id || uid("container"),
        type: "container",
        name: "Divider",
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.max(24, Math.round(box.width)),
        height: Math.max(2, Math.round(parseLengthPx(style.height, 2) ?? 2)),
        opacity: 1,
        background: bg,
        groupId: inheritedGroupId,
      });
      return isAbs ? 0 : 16 + margins.top + margins.bottom;
    }

    if (node.tag === "img") {
      const src = node.attrs.src || "";
      if (!src) return 0;
      const imgW = parseLengthPx(style.width || node.attrs.width, box.width, fs) ?? Math.min(480, box.width);
      const imgH = parseLengthPx(style.height || node.attrs.height, box.height, fs) ?? 260;
      pushComp({
        id: node.attrs.id || uid("image"),
        type: "image",
        name: node.attrs.alt || "Image",
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(imgW),
        height: Math.round(imgH),
        opacity: style.opacity ? Number(style.opacity) || 1 : 1,
        src,
        borderRadius: parseLengthPx(style["border-radius"], imgW, fs),
        groupId: inheritedGroupId,
      });
      return isAbs ? 0 : imgH + margins.top + margins.bottom;
    }

    if (node.tag === "svg") {
      const svgW = parseLengthPx(style.width || node.attrs.width, box.width, fs) ?? Math.min(400, box.width);
      const svgH = parseLengthPx(style.height || node.attrs.height, box.height, fs) ?? 220;
      const svgMarkup = node.outerHtml.includes("xmlns=")
        ? node.outerHtml
        : node.outerHtml.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
      const dataUri = `data:image/svg+xml;utf8,${encodeURIComponent(svgMarkup)}`;
      pushComp({
        id: node.attrs.id || uid("image"),
        type: "image",
        name: node.attrs["aria-label"] || "Vector graphic",
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(svgW),
        height: Math.round(svgH),
        opacity: 1,
        src: dataUri,
        groupId: inheritedGroupId,
      });
      return isAbs ? 0 : svgH + margins.top + margins.bottom;
    }

    if (node.tag === "table") {
      const th = emitTableComponent(node, style, ancestors, box);
      return isAbs ? 0 : th + margins.top + margins.bottom;
    }

    if (node.tag === "input" || node.tag === "textarea") {
      const inpW = parseLengthPx(style.width, box.width, fs) ?? Math.min(360, box.width);
      const inpH = parseLengthPx(style.height, box.height, fs) ?? (node.tag === "textarea" ? 96 : 44);
      pushComp({
        id: node.attrs.id || uid("input"),
        type: "input",
        name: node.attrs.placeholder || node.attrs.name || "Input",
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(inpW),
        height: Math.round(inpH),
        opacity: 1,
        text: node.tag === "textarea" ? stripTags(node.innerHtml) : (node.attrs.value || ""),
        placeholder: node.attrs.placeholder || "",
        fontSize: Math.round(fs),
        color: style.color ? cssColorValue(style.color) : "#0f172a",
        background: extractBackgroundString(style) || "#ffffff",
        border: extractBorderString(style) || "1px solid #cbd5e1",
        borderRadius: parseLengthPx(style["border-radius"], inpW, fs) ?? 8,
        padding: 10,
        groupId: inheritedGroupId,
      });
      return isAbs ? 0 : inpH + margins.top + margins.bottom;
    }

    const elChildren = node.children.filter((c): c is HtmlNode => typeof c !== "string");
    if (isLeafTextContainer(node)) {
      const marker = approxListMarker(node, ancestors, style);
      const h = emitTextComponent(node, style, box, inheritedGroupId, undefined, marker);
      return isAbs ? 0 : h + margins.top + margins.bottom;
    }

    const bg = extractBackgroundString(style);
    const borderStr = extractBorderString(style);
    const boxShadow = style["box-shadow"] && style["box-shadow"] !== "none" ? style["box-shadow"] : undefined;
    const hasVisualBox = Boolean(bg || borderStr || boxShadow);

    let boxComp: SlideComponent | undefined;
    const currentGroupId = inheritedGroupId || (hasVisualBox && elChildren.length > 0 ? uid("grp") : undefined);

    if (hasVisualBox) {
      const parsedBorder = borderStr ? parseBorder(borderStr) : undefined;
      const radius = parseLengthPx(style["border-radius"], box.width, fs);
      boxComp = {
        id: node.attrs.id || uid("container"),
        type: "container",
        name:
          node.attrs["data-name"] ||
          node.attrs["aria-label"] ||
          (getNodeClasses(node)[0] ? `Box (.${getNodeClasses(node)[0]})` : "Container"),
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.max(8, Math.round(box.width)),
        height: Math.max(4, Math.round(parseLengthPx(style.height || style["min-height"], box.height, fs) ?? 48)),
        opacity: style.opacity ? Number(style.opacity) || 1 : 1,
        background: bg,
        borderRadius: radius && radius > 0 ? Math.round(radius) : undefined,
        border: borderStr,
        borderWidth: parsedBorder && parsedBorder.width > 0 ? parsedBorder.width : undefined,
        borderStyle: parsedBorder && parsedBorder.width > 0 ? parsedBorder.style : undefined,
        borderColor: parsedBorder && parsedBorder.width > 0 ? parsedBorder.color : undefined,
        boxShadow,
        groupId: currentGroupId,
      };
      pushComp(boxComp);
    }

    const innerX = box.x + paddings.left;
    const innerY = box.y + paddings.top;
    const innerW = Math.max(40, box.width - paddings.left - paddings.right);
    const innerH = Math.max(24, box.height - paddings.top - paddings.bottom);
    const nextPosContainer: LayoutBox =
      isAbs || style.position === "relative"
        ? { x: box.x, y: box.y, width: box.width, height: box.height }
        : posContainer;
    const nextAncestors = [...ancestors, node];

    const display = (style.display || "").toLowerCase();
    const gapPx =
      parseLengthPx(style.gap || style["column-gap"] || style["row-gap"], innerW, fs) ??
      (display.includes("grid") || display.includes("flex") ? 16 : 10);

    const flowChildren = elChildren.filter((child) => {
      const childSt = computeNodeStyle(child, nextAncestors, style, stylesheet);
      return childSt.position !== "absolute" && childSt.position !== "fixed" && childSt.display !== "none";
    });
    const absChildren = elChildren.filter((child) => {
      const childSt = computeNodeStyle(child, nextAncestors, style, stylesheet);
      return (childSt.position === "absolute" || childSt.position === "fixed") && childSt.display !== "none";
    });

    for (const child of node.children) {
      if (typeof child === "string") {
        const directTxt = stripTags(child);
        if (directTxt) {
          emitTextComponent(
            { tag: "span", attrs: {}, rawAttrs: "", children: [child], innerHtml: child, outerHtml: child },
            style,
            { x: innerX, y: innerY, width: innerW, height: innerH },
            currentGroupId,
          );
        }
      }
    }

    let contentHeight = 0;

    if (display.includes("grid") && flowChildren.length > 0) {
      const cols = parseGridTemplateTracks(style["grid-template-columns"], innerW, flowChildren.length, gapPx);
      const colW = Math.max(60, Math.floor((innerW - gapPx * (cols - 1)) / cols));
      let rowY = innerY;
      for (let rStart = 0; rStart < flowChildren.length; rStart += cols) {
        const rowSlice = flowChildren.slice(rStart, rStart + cols);
        let rowMaxH = 0;
        for (let cIdx = 0; cIdx < rowSlice.length; cIdx++) {
          const child = rowSlice[cIdx]!;
          const cellBox: LayoutBox = {
            x: innerX + cIdx * (colW + gapPx),
            y: rowY,
            width: colW,
            height: innerH,
          };
          const h = walkNode(child, nextAncestors, style, cellBox, nextPosContainer, currentGroupId);
          if (h > rowMaxH) rowMaxH = h;
        }
        rowY += rowMaxH + gapPx;
      }
      contentHeight = Math.max(0, rowY - innerY - gapPx);
    } else if (
      display.includes("flex") &&
      (style["flex-direction"] ?? "row").toLowerCase().startsWith("row") &&
      flowChildren.length > 1
    ) {
      const count = flowChildren.length;
      const colW = Math.max(50, Math.floor((innerW - gapPx * (count - 1)) / count));
      let curX = innerX;
      let maxH = 0;
      for (const child of flowChildren) {
        const childSt = computeNodeStyle(child, nextAncestors, style, stylesheet);
        const explicitChildW = parseLengthPx(childSt.width || childSt["flex-basis"], innerW, fs);
        const w = explicitChildW ?? colW;
        const childBox: LayoutBox = { x: curX, y: innerY, width: w, height: innerH };
        const h = walkNode(child, nextAncestors, style, childBox, nextPosContainer, currentGroupId);
        if (h > maxH) maxH = h;
        curX += w + gapPx;
      }
      contentHeight = maxH;
    } else {
      let curY = innerY;
      for (const child of flowChildren) {
        const childBox: LayoutBox = { x: innerX, y: curY, width: innerW, height: innerH };
        const h = walkNode(child, nextAncestors, style, childBox, nextPosContainer, currentGroupId);
        if (h > 0) {
          curY += h + (display.includes("flex") ? gapPx : 8);
        }
      }
      contentHeight = Math.max(0, curY - innerY);
    }

    for (const absChild of absChildren) {
      walkNode(absChild, nextAncestors, style, box, nextPosContainer, currentGroupId);
    }

    const explicitH = parseLengthPx(style.height || style["min-height"], box.height, fs);
    const totalBoxH = Math.max(
      explicitH ?? 0,
      contentHeight + paddings.top + paddings.bottom,
      hasVisualBox ? 24 : 0,
    );

    if (boxComp && explicitH === undefined && totalBoxH > 0) {
      boxComp.height = Math.max(4, Math.round(totalBoxH * scaleY));
    }

    return isAbs ? 0 : totalBoxH + margins.top + margins.bottom;
  };

  const rootPosBox: LayoutBox = { x: 0, y: 0, width: rawSlideW, height: rawSlideH };
  const rootPaddings = parseBoxSidesPx(rootStyle, "padding", rawSlideW, 16);
  const defaultPadX = rootPaddings.left || (isSlideMode ? 48 : 48);
  const defaultPadY = rootPaddings.top || (isSlideMode ? 40 : 40);
  const rootFlowBox: LayoutBox = {
    x: defaultPadX,
    y: defaultPadY,
    width: Math.max(200, rawSlideW - defaultPadX - (rootPaddings.right || defaultPadX)),
    height: Math.max(200, rawSlideH - defaultPadY - (rootPaddings.bottom || defaultPadY)),
  };

  if (slideNode) {
    const slideAncestors = [...rootAncestors, slideNode];
    const children = slideNode.children.filter((c): c is HtmlNode => typeof c !== "string");
    const absChildren = children.filter((c) => {
      const st = computeNodeStyle(c, slideAncestors, rootStyle, stylesheet);
      return st.position === "absolute" || st.position === "fixed";
    });
    const flowChildren = children.filter((c) => {
      const st = computeNodeStyle(c, slideAncestors, rootStyle, stylesheet);
      return st.position !== "absolute" && st.position !== "fixed";
    });

    let curY = rootFlowBox.y;
    for (const child of flowChildren) {
      const h = walkNode(
        child,
        slideAncestors,
        rootStyle,
        { x: rootFlowBox.x, y: curY, width: rootFlowBox.width, height: rootFlowBox.height },
        rootPosBox,
      );
      if (h > 0) curY += h + 12;
    }
    for (const absChild of absChildren) {
      walkNode(absChild, slideAncestors, rootStyle, rootFlowBox, rootPosBox);
    }

    if (slide.components.length === 0 && stripTags(slideNode.innerHtml)) {
      emitTextComponent(slideNode, rootStyle, rootFlowBox);
    }

    if (!isSlideMode && curY + 60 > SLIDE_HEIGHT) {
      slide.height = Math.round(curY + 60);
    }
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
      html: sanitizeBlockExportHtml(slideHtml.trim()),
    });
  }

  return slide;
}

function extractApproxSlide(markup: string, index: number): Slide {
  const stylesheet = parseStylesheetFromHtml(markup);
  return extractApproxSlideFromDocument(markup, index, stylesheet, undefined, {}, isSlideDeckMarkup(markup));
}

export function htmlToDeck(html: string): Deck {
  const existing = parseDeckJson(html);
  if (existing) return existing;

  const exported = parseExportedDeck(html);
  if (exported) return exported;

  const trimmed = html.trim();
  if (!trimmed) return emptyDeck("Imported deck");

  const title = unescapeHtml(html.match(/<title>([^<]+)<\/title>/i)?.[1] ?? "Imported deck");
  const deck = emptyDeck(title);
  deck.rawHtml = trimmed;
  const fontCss = extractFontCssFromHtml(trimmed);
  if (fontCss) deck.fontCss = fontCss;
  const slideMode = isSlideDeckMarkup(trimmed);
  deck.mode = slideMode ? "slide" : "free";

  const stylesheet = parseStylesheetFromHtml(trimmed);
  const tree = parseHtmlFragment(trimmed);
  const htmlNode = tree.find((n) => n.tag === "html") ?? {
    tag: "html",
    attrs: {},
    rawAttrs: "",
    children: tree,
    innerHtml: trimmed,
    outerHtml: trimmed,
  };
  const bodyNode = htmlNode.children.find((c): c is HtmlNode => typeof c !== "string" && c.tag === "body");
  const htmlStyle = computeNodeStyle(htmlNode, [], {}, stylesheet);
  const bodyStyle = bodyNode ? computeNodeStyle(bodyNode, [htmlNode], htmlStyle, stylesheet) : htmlStyle;
  const docBg = extractBackgroundString(bodyStyle) || extractBackgroundString(htmlStyle);

  const declaredPageSize = detectDeclaredPageSize(trimmed);
  const blocks = splitSlideMarkup(trimmed);
  deck.slides = blocks.map((block, index) =>
    extractApproxSlideFromDocument(block, index, stylesheet, docBg, bodyStyle, slideMode, declaredPageSize),
  );
  const first = deck.slides[0];
  if (first?.width) deck.width = first.width;
  if (first?.height) deck.height = first.height;
  ensureDeckFontImports(deck);
  return deck;
}

export function deckSummary(deck: Deck): string {
  const totalLayers = deck.slides.reduce((sum, s) => sum + s.components.length, 0);
  const counts: Record<string, number> = {};
  for (const s of deck.slides) {
    for (const c of s.components) {
      counts[c.type] = (counts[c.type] ?? 0) + 1;
    }
  }
  const breakdown = Object.entries(counts)
    .map(([type, count]) => `${count} ${type}`)
    .join(", ");
  const layerSummary = breakdown ? `${totalLayers} layers (${breakdown})` : `${totalLayers} layers`;
  return `${deck.title} · ${deck.slides.length} slide${deck.slides.length === 1 ? "" : "s"} · ${layerSummary} · ${deck.source} · ${deck.updatedAt}`;
}
