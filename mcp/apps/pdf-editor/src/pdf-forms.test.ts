import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PDFArray,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  StandardFonts,
  decodePDFRawStream,
  degrees,
} from "pdf-lib";
import { docToPdf } from "./pdf-export.ts";
import { applyFormEdits, inspectPdfForms } from "./pdf-forms.ts";
import { blankPage, type PdfDoc, type Rotation } from "./types.ts";

function pageContentText(doc: PDFDocument, pageIndex: number): string {
  const page = doc.getPage(pageIndex);
  const contents = page.node.get(PDFName.of("Contents"));
  const refs: PDFRef[] = [];
  if (contents instanceof PDFRef) {
    refs.push(contents);
  } else if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const item = contents.get(i);
      if (item instanceof PDFRef) refs.push(item);
    }
  }
  const chunks: string[] = [];
  for (const ref of refs) {
    const obj = doc.context.lookup(ref);
    if (obj instanceof PDFRawStream) {
      const decoded = decodePDFRawStream(obj).decode();
      chunks.push(Buffer.from(decoded).toString("latin1"));
    }
  }
  return chunks.join("\n");
}

async function makeAllFieldsPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page1 = doc.addPage([600, 800]);
  const page2 = doc.addPage([600, 800]);
  const form = doc.getForm();

  const nameField = form.createTextField("full_name");
  nameField.setText("Alice");
  nameField.setMaxLength(10);
  nameField.addToPage(page1, { x: 50, y: 700, width: 200, height: 24, borderWidth: 0 });

  const notesField = form.createTextField("notes");
  notesField.enableMultiline();
  notesField.enableReadOnly();
  notesField.setText("Line 1\nLine 2");
  notesField.addToPage(page1, { x: 50, y: 600, width: 200, height: 60 });

  const agreeBox = form.createCheckBox("agree");
  agreeBox.check();
  agreeBox.addToPage(page1, { x: 50, y: 550, width: 18, height: 18 });

  const planRadio = form.createRadioGroup("plan");
  planRadio.addOptionToPage("free", page1, { x: 50, y: 500, width: 16, height: 16 });
  planRadio.addOptionToPage("pro", page1, { x: 100, y: 500, width: 16, height: 16 });
  planRadio.select("pro");

  const countryDrop = form.createDropdown("country");
  countryDrop.addOptions(["DE", "US", "UK"]);
  countryDrop.select("DE");
  countryDrop.addToPage(page2, { x: 60, y: 700, width: 140, height: 24 });

  const tagsList = form.createOptionList("tags");
  tagsList.addOptions(["alpha", "beta", "gamma"]);
  tagsList.enableMultiselect();
  tagsList.select(["alpha", "gamma"]);
  tagsList.addToPage(page2, { x: 60, y: 580, width: 140, height: 80 });

  return doc.save();
}

test("inspectPdfForms returns [] on empty, malformed, form-less, and XFA-only PDFs", async () => {
  assert.deepEqual(await inspectPdfForms(new Uint8Array()), []);
  assert.deepEqual(await inspectPdfForms(new TextEncoder().encode("not a pdf")), []);

  const plainDoc = await PDFDocument.create();
  plainDoc.addPage([400, 400]);
  assert.deepEqual(await inspectPdfForms(await plainDoc.save()), []);

  const xfaDoc = await PDFDocument.create();
  xfaDoc.addPage([400, 400]);
  const xfaStream = xfaDoc.context.flateStream("<xdp:xdp/>");
  const xfaStreamRef = xfaDoc.context.register(xfaStream);
  const acroFormDict = xfaDoc.context.obj({
    Fields: [],
    XFA: xfaStreamRef,
  });
  xfaDoc.catalog.set(PDFName.of("AcroForm"), xfaDoc.context.register(acroFormDict));
  assert.deepEqual(await inspectPdfForms(await xfaDoc.save()), []);
});

test("inspectPdfForms inspects all 5 field types and flags accurately", async () => {
  const bytes = await makeAllFieldsPdf();
  const fields = await inspectPdfForms(bytes);
  const byName = new Map(fields.map((f) => [f.name, f]));

  assert.equal(fields.length, 6);

  const fullName = byName.get("full_name")!;
  assert.equal(fullName.type, "text");
  assert.equal(fullName.value, "Alice");
  assert.equal(fullName.maxLength, 10);
  assert.equal(fullName.multiline, undefined);
  assert.equal(fullName.readOnly, false);
  assert.equal(fullName.widgets.length, 1);
  assert.deepEqual(fullName.widgets[0], {
    pageIndex: 0,
    x: 50,
    y: 800 - (700 + 24),
    width: 200,
    height: 24,
  });

  const notes = byName.get("notes")!;
  assert.equal(notes.type, "text");
  assert.equal(notes.value, "Line 1\nLine 2");
  assert.equal(notes.multiline, true);
  assert.equal(notes.readOnly, true);

  const agree = byName.get("agree")!;
  assert.equal(agree.type, "checkbox");
  assert.equal(agree.value, true);

  const plan = byName.get("plan")!;
  assert.equal(plan.type, "radio");
  assert.equal(plan.value, "pro");
  assert.deepEqual(plan.options, ["free", "pro"]);
  assert.equal(plan.widgets.length, 2);

  const country = byName.get("country")!;
  assert.equal(country.type, "dropdown");
  assert.equal(country.value, "DE");
  assert.deepEqual(country.options, ["DE", "US", "UK"]);
  assert.equal(country.widgets[0]?.pageIndex, 1);

  const tags = byName.get("tags")!;
  assert.equal(tags.type, "optionList");
  assert.equal(tags.multiSelect, true);
  assert.deepEqual(tags.value, ["alpha", "gamma"]);
  assert.deepEqual(tags.options, ["alpha", "beta", "gamma"]);
  assert.equal(tags.widgets[0]?.pageIndex, 1);
});

test("inspectPdfForms handles page rotations (0, 90, 180, 270), non-zero CropBox, and Annots fallback", async () => {
  const doc = await PDFDocument.create();
  const form = doc.getForm();
  const rotations: Rotation[] = [0, 90, 180, 270];

  rotations.forEach((rot, idx) => {
    const page = doc.addPage([600, 400]);
    // CropBox x=20..520 (w=500), y=30..380 (h=350)
    page.setCropBox(20, 30, 500, 350);
    if (rot) page.setRotation(degrees(rot));

    const f = form.createTextField(`field_${rot}`);
    // Place widget in PDF user space inside the CropBox: x=60..160 (w=100), y=80..110 (h=30)
    f.addToPage(page, { x: 60, y: 80, width: 100, height: 30, borderWidth: 0 });
    // Remove /P from widget on rotation 270 to exercise Annots fallback resolution
    if (idx === 3) {
      for (const w of f.acroField.getWidgets()) {
        w.dict.delete(PDFName.of("P"));
      }
    }
  });

  const fields = await inspectPdfForms(await doc.save());
  const byName = new Map(fields.map((f) => [f.name, f]));

  // Box: x0=20, y0=30, x1=520, y1=380; Widget: x=60..160, y=80..110
  // rot 0: dx = px - 20 => [40, 140], dy = 380 - py => [270, 300]
  assert.deepEqual(byName.get("field_0")!.widgets[0], {
    pageIndex: 0,
    x: 40,
    y: 270,
    width: 100,
    height: 30,
  });

  // rot 90: dx = py - 30 => [50, 80] (w=30), dy = px - 20 => [40, 140] (h=100)
  assert.deepEqual(byName.get("field_90")!.widgets[0], {
    pageIndex: 1,
    x: 50,
    y: 40,
    width: 30,
    height: 100,
  });

  // rot 180: dx = 520 - px => [360, 460] (w=100), dy = py - 30 => [50, 80] (h=30)
  assert.deepEqual(byName.get("field_180")!.widgets[0], {
    pageIndex: 2,
    x: 360,
    y: 50,
    width: 100,
    height: 30,
  });

  // rot 270: dx = 380 - py => [270, 300] (w=30), dy = 520 - px => [360, 460] (h=100)
  assert.deepEqual(byName.get("field_270")!.widgets[0], {
    pageIndex: 3,
    x: 270,
    y: 360,
    width: 30,
    height: 100,
  });
});

test("applyFormEdits updates all field types, clamps maxLength, sanitizes Unicode, and flattens", async () => {
  const bytes = await makeAllFieldsPdf();
  const doc = await PDFDocument.load(bytes);

  applyFormEdits(
    doc,
    {
      full_name: "VeryLongNameOverLimit",
      notes: "Updated 🚀 text",
      agree: "off",
      plan: "free",
      country: "US",
      tags: ["beta", "gamma"],
    },
    false,
  );

  const updated = await inspectPdfForms(await doc.save());
  const byName = new Map(updated.map((f) => [f.name, f]));
  assert.equal(byName.get("full_name")!.value, "VeryLongNa");
  assert.equal(byName.get("notes")!.value, "Updated ? text");
  assert.equal(byName.get("agree")!.value, false);
  assert.equal(byName.get("plan")!.value, "free");
  assert.equal(byName.get("country")!.value, "US");
  assert.deepEqual(byName.get("tags")!.value, ["beta", "gamma"]);

  // Now flatten
  const docToFlatten = await PDFDocument.load(bytes);
  applyFormEdits(
    docToFlatten,
    {
      full_name: "Bob",
      agree: false,
      plan: "free",
      country: "UK",
    },
    true,
  );
  assert.equal(docToFlatten.getForm().getFields().length, 0);
  const flattenedBytes = await docToFlatten.save();
  assert.deepEqual(await inspectPdfForms(flattenedBytes), []);
  const reloaded = await PDFDocument.load(flattenedBytes);
  assert.ok(pageContentText(reloaded, 0).includes("FlatWidget"));
});

test("applyFormEdits removes unrenderable widgets cleanly when flattening", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const form = doc.getForm();
  const good = form.createTextField("good");
  good.setText("KeepMe");
  good.addToPage(page, { x: 20, y: 300, width: 120, height: 24 });

  // Create a broken field with missing /AP and missing /P
  const broken = form.createTextField("broken");
  broken.addToPage(page, { x: 20, y: 200, width: 120, height: 24 });
  for (const w of broken.acroField.getWidgets()) {
    w.dict.delete(PDFName.of("AP"));
    w.dict.delete(PDFName.of("P"));
  }
  // Remove Annots entry for broken widget's ref so findPageForAnnotationRef also fails
  const annots = page.node.Annots();
  if (annots && annots.size() > 1) {
    annots.remove(1);
  }

  applyFormEdits(doc, { good: "Flattened" }, true);
  assert.equal(doc.getForm().getFields().length, 0);
  const reloaded = await PDFDocument.load(await doc.save());
  assert.ok(pageContentText(reloaded, 0).includes("FlatWidget"));
});

test("docToPdf preserves interactive AcroForms across page reordering, dropping, duplicating, and blank insertions", async () => {
  const sourceBytes = await makeAllFieldsPdf();
  // Source has page 0 (full_name, notes, agree, plan) and page 1 (country, tags).
  // Reorder to: [page 1, blank page, page 1 (duplicate)] and drop page 0.
  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    title: "Form Reorder Test",
    source: "user",
    updatedAt: new Date().toISOString(),
    formValues: {
      country: "UK",
      tags: "beta",
    },
    pages: [
      { id: "p-src-1", name: "Page 2", sourceIndex: 1, width: 600, height: 800, rotation: 0, background: "#ffffff", components: [] },
      blankPage(600, 800, "Blank Middle"),
      {
        id: "p-src-1-dup",
        name: "Page 2 Dup",
        sourceIndex: 1,
        width: 600,
        height: 800,
        rotation: 0,
        background: "#ffffff",
        components: [],
      },
    ],
  };

  const outBytes = await docToPdf(doc, sourceBytes);
  const outPdf = await PDFDocument.load(outBytes);
  assert.equal(outPdf.getPageCount(), 3);

  const fields = await inspectPdfForms(outBytes);
  const names = fields.map((f) => f.name).sort();
  // Fields from dropped page 0 must be removed; fields from page 1 must remain interactive.
  assert.deepEqual(names, ["country", "tags"]);
  const byName = new Map(fields.map((f) => [f.name, f]));
  assert.equal(byName.get("country")!.value, "UK");
  assert.equal(byName.get("country")!.widgets[0]?.pageIndex, 0);
  assert.deepEqual(byName.get("tags")!.value, ["beta"]);
  assert.equal(byName.get("tags")!.widgets[0]?.pageIndex, 0);
});

test("docToPdf flattens AcroForms when doc.flattenForms or options.flatten is true", async () => {
  const sourceBytes = await makeAllFieldsPdf();
  const doc: PdfDoc = {
    version: 1,
    lastEditedBy: "user",
    title: "Flatten Test",
    source: "user",
    updatedAt: new Date().toISOString(),
    flattenForms: true,
    formValues: {
      full_name: "Carol",
      agree: false,
    },
    pages: [
      { id: "p0", name: "P1", sourceIndex: 0, width: 600, height: 800, rotation: 0, background: "#ffffff", components: [] },
      { id: "p1", name: "P2", sourceIndex: 1, width: 600, height: 800, rotation: 0, background: "#ffffff", components: [] },
    ],
  };

  const outBytes = await docToPdf(doc, sourceBytes);
  assert.deepEqual(await inspectPdfForms(outBytes), []);
  const reloaded = await PDFDocument.load(outBytes);
  assert.equal(reloaded.getPageCount(), 2);
  assert.ok(pageContentText(reloaded, 0).includes("FlatWidget"));

  // Also check options.flatten override when doc.flattenForms is omitted
  const doc2: PdfDoc = { ...doc, flattenForms: undefined };
  const outBytes2 = await docToPdf(doc2, sourceBytes, { flatten: true });
  assert.deepEqual(await inspectPdfForms(outBytes2), []);
});
