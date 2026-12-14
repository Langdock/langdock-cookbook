import {
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFField,
  PDFFont,
  PDFForm,
  PDFName,
  PDFOptionList,
  PDFRadioGroup,
  PDFRef,
  PDFTextField,
} from "pdf-lib";
import type { Rotation } from "./types.ts";

export type PdfFormFieldType = "text" | "checkbox" | "radio" | "dropdown" | "optionList";

export type PdfFormWidgetRect = {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type PdfFormFieldInfo = {
  name: string;
  type: PdfFormFieldType;
  value: string | boolean | string[];
  options?: string[];
  readOnly: boolean;
  multiline?: boolean;
  maxLength?: number;
  multiSelect?: boolean;
  widgets: PdfFormWidgetRect[];
};

function normalizeRotation(angle: number): Rotation {
  const r = (((Math.round(angle / 90) * 90) % 360) + 360) % 360;
  return r as Rotation;
}

function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function pdfRectToDisplay(
  rect: { x: number; y: number; width: number; height: number },
  box: { x: number; y: number; width: number; height: number },
  rotation: Rotation,
  pageIndex: number,
): PdfFormWidgetRect {
  const x0 = box.x;
  const y0 = box.y;
  const x1 = box.x + box.width;
  const y1 = box.y + box.height;

  const toDisplay = (px: number, py: number): { x: number; y: number } => {
    switch (rotation) {
      case 90:
        return { x: py - y0, y: px - x0 };
      case 180:
        return { x: x1 - px, y: py - y0 };
      case 270:
        return { x: y1 - py, y: x1 - px };
      default:
        return { x: px - x0, y: y1 - py };
    }
  };

  const p1 = toDisplay(rect.x, rect.y);
  const p2 = toDisplay(rect.x + rect.width, rect.y + rect.height);
  return {
    pageIndex,
    x: Math.min(p1.x, p2.x),
    y: Math.min(p1.y, p2.y),
    width: Math.abs(p2.x - p1.x),
    height: Math.abs(p2.y - p1.y),
  };
}

/**
 * Inspect AcroForm fields in a PDF and return field metadata + widget rectangles
 * in displayed top-left page coordinates (accounting for page rotation and CropBox).
 * Returns [] on empty, malformed, form-less, or XFA-only PDFs.
 */
export async function inspectPdfForms(bytes: Uint8Array): Promise<PdfFormFieldInfo[]> {
  if (!bytes || bytes.length === 0) return [];
  try {
    const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const acroFormDict = pdfDoc.catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict);
    if (!acroFormDict) return [];

    const fieldsArray = acroFormDict.lookupMaybe(PDFName.of("Fields"), PDFArray);
    if (!fieldsArray || fieldsArray.size() === 0) return [];

    const form = pdfDoc.getForm();
    const fields = form.getFields();
    if (!fields.length) return [];

    const pages = pdfDoc.getPages();
    const pageIndexByRef = new Map<PDFRef, number>();
    const pageIndexByAnnotRef = new Map<PDFRef, number>();
    pages.forEach((page, idx) => {
      pageIndexByRef.set(page.ref, idx);
      const annots = page.node.Annots();
      if (!annots) return;
      for (let i = 0; i < annots.size(); i++) {
        const ref = annots.get(i);
        if (ref instanceof PDFRef) pageIndexByAnnotRef.set(ref, idx);
      }
    });

    const resolvePageIndex = (widget: ReturnType<typeof fields[number]["acroField"]["getWidgets"]>[number]): number => {
      const pRef = widget.P();
      if (pRef instanceof PDFRef) {
        const idx = pageIndexByRef.get(pRef);
        if (idx !== undefined) return idx;
      }
      const wRef = pdfDoc.context.getObjectRef(widget.dict);
      if (wRef) {
        const idx = pageIndexByAnnotRef.get(wRef);
        if (idx !== undefined) return idx;
      }
      return -1;
    };

    const out: PdfFormFieldInfo[] = [];
    for (const field of fields) {
      let base: Omit<PdfFormFieldInfo, "name" | "readOnly" | "widgets"> | null = null;
      if (field instanceof PDFTextField) {
        const maxLength = safeCall(() => field.getMaxLength(), undefined);
        const multiline = safeCall(() => field.isMultiline(), false);
        base = {
          type: "text",
          value: safeCall(() => field.getText() ?? "", ""),
          ...(multiline ? { multiline: true } : {}),
          ...(maxLength !== undefined ? { maxLength } : {}),
        };
      } else if (field instanceof PDFCheckBox) {
        base = {
          type: "checkbox",
          value: safeCall(() => field.isChecked(), false),
        };
      } else if (field instanceof PDFRadioGroup) {
        base = {
          type: "radio",
          value: safeCall(() => field.getSelected() ?? "", ""),
          options: safeCall(() => field.getOptions(), []),
        };
      } else if (field instanceof PDFDropdown) {
        const multiSelect = safeCall(() => field.isMultiselect(), false);
        const selected = safeCall(() => field.getSelected(), [] as string[]);
        base = {
          type: "dropdown",
          value: multiSelect ? selected : (selected[0] ?? ""),
          options: safeCall(() => field.getOptions(), []),
          ...(multiSelect ? { multiSelect: true } : {}),
        };
      } else if (field instanceof PDFOptionList) {
        const multiSelect = safeCall(() => field.isMultiselect(), false);
        const selected = safeCall(() => field.getSelected(), [] as string[]);
        base = {
          type: "optionList",
          value: multiSelect ? selected : (selected[0] ?? ""),
          options: safeCall(() => field.getOptions(), []),
          ...(multiSelect ? { multiSelect: true } : {}),
        };
      } else {
        continue;
      }

      const widgets: PdfFormWidgetRect[] = [];
      for (const widget of field.acroField.getWidgets()) {
        const pageIndex = resolvePageIndex(widget);
        if (pageIndex < 0) continue;
        const rect = safeCall(() => widget.getRectangle(), null);
        if (!rect) continue;
        const page = pages[pageIndex]!;
        const box = page.getCropBox();
        const rotation = normalizeRotation(page.getRotation().angle);
        widgets.push(pdfRectToDisplay(rect, box, rotation, pageIndex));
      }

      out.push({
        name: field.getName(),
        readOnly: safeCall(() => field.isReadOnly(), false),
        ...base,
        widgets,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function safeRemoveField(pdfDoc: PDFDocument, form: PDFForm, field: PDFField): void {
  try {
    form.removeField(field);
    return;
  } catch {
    // Fallback when pdf-lib removeField throws due to missing /AP or missing page ref
  }
  const widgets = field.acroField.getWidgets();
  const pages = pdfDoc.getPages();
  for (const w of widgets) {
    const wRef = pdfDoc.context.getObjectRef(w.dict);
    if (wRef) {
      for (const page of pages) {
        try {
          page.node.removeAnnot(wRef);
        } catch {
          // Ignore
        }
      }
      pdfDoc.context.delete(wRef);
    }
  }
  try {
    for (const page of pages) {
      page.node.removeAnnot(field.ref);
    }
  } catch {
    // Ignore
  }
  try {
    form.acroForm.removeField(field.acroField);
  } catch {
    // Ignore
  }
  try {
    pdfDoc.context.delete(field.ref);
  } catch {
    // Ignore
  }
}

function sanitizeForFont(text: string, font: PDFFont): string {
  let out = "";
  for (const ch of text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ")) {
    if (ch === "\n") {
      out += ch;
      continue;
    }
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += ch === "\u00a0" ? " " : "?";
    }
  }
  return out;
}

/**
 * Apply edited AcroForm values to a PDFDocument and optionally flatten all fields
 * into page content streams. Safe to call on PDFs without an AcroForm.
 */
export function applyFormEdits(
  pdfDoc: PDFDocument,
  formValues?: Record<string, string | boolean | string[]>,
  flattenForms?: boolean,
): void {
  if (!pdfDoc.catalog.has(PDFName.of("AcroForm"))) return;
  const hasValues = Boolean(formValues && Object.keys(formValues).length > 0);
  if (!hasValues && !flattenForms) return;

  const form = pdfDoc.getForm();
  if (!form.getFields().length) return;

  if (hasValues) {
    for (const [name, rawValue] of Object.entries(formValues!)) {
      if (rawValue === undefined || rawValue === null) continue;
      const field = form.getFieldMaybe(name);
      if (!field) continue;

      try {
        if (field instanceof PDFTextField) {
          const raw = typeof rawValue === "boolean" ? (rawValue ? "true" : "") : String(rawValue);
          const maxLen = field.getMaxLength();
          field.setText(maxLen !== undefined ? raw.slice(0, maxLen) : raw);
        } else if (field instanceof PDFCheckBox) {
          const checked =
            typeof rawValue === "boolean"
              ? rawValue
              : /^(true|yes|on|1)$/i.test(String(rawValue).trim());
          if (checked) field.check();
          else field.uncheck();
        } else if (field instanceof PDFRadioGroup) {
          const val = String(rawValue);
          if (!val) {
            field.clear();
          } else if (field.getOptions().includes(val)) {
            field.select(val);
          }
        } else if (field instanceof PDFDropdown) {
          const rawArr = Array.isArray(rawValue) ? rawValue.map(String) : null;
          const str = rawArr ? rawArr[0] ?? "" : String(rawValue);
          if (!str && (!rawArr || rawArr.length <= 1)) {
            field.clear();
          } else if (field.isMultiselect()) {
            const opts = new Set(field.getOptions());
            const list = rawArr ?? str.split(",").map((s) => s.trim()).filter(Boolean);
            const valid = field.isEditable() ? list : list.filter((v) => opts.has(v));
            if (valid.length) field.select(valid);
            else field.clear();
          } else if (field.isEditable() || field.getOptions().includes(str)) {
            field.select(str);
          }
        } else if (field instanceof PDFOptionList) {
          const rawArr = Array.isArray(rawValue) ? rawValue.map(String) : null;
          const str = rawArr ? rawArr[0] ?? "" : String(rawValue);
          if (!str && (!rawArr || rawArr.length <= 1)) {
            field.clear();
          } else if (field.isMultiselect()) {
            const opts = new Set(field.getOptions());
            const list = rawArr ?? str.split(",").map((s) => s.trim()).filter(Boolean);
            const valid = list.filter((v) => opts.has(v));
            if (valid.length) field.select(valid);
            else field.clear();
          } else if (field.getOptions().includes(str)) {
            field.select(str);
          }
        }
      } catch {
        // Ignore individual field conversion errors so export remains resilient.
      }
    }
  }

  try {
    form.updateFieldAppearances();
  } catch {
    const defaultFont = form.getDefaultFont();
    for (const field of form.getFields()) {
      if (!field.needsAppearancesUpdate()) continue;
      try {
        field.defaultUpdateAppearances(defaultFont);
      } catch {
        if (field instanceof PDFTextField) {
          try {
            field.setText(sanitizeForFont(field.getText() ?? "", defaultFont));
            field.defaultUpdateAppearances(defaultFont);
          } catch {
            // Ignore un-renderable field appearance
          }
        }
      }
    }
  }

  if (flattenForms) {
    try {
      form.flatten({ updateFieldAppearances: false });
    } catch {
      // Remove fields whose widgets lack an appearance stream or page reference, then retry flatten.
      const pages = pdfDoc.getPages();
      const pageSet = new Set(pages.map((p) => p.ref));
      for (const field of [...form.getFields()]) {
        const widgets = field.acroField.getWidgets();
        const valid =
          widgets.length > 0 &&
          widgets.every((w) =>
            safeCall(() => {
              const pRef = w.P();
              const hasPage =
                (pRef instanceof PDFRef && pageSet.has(pRef)) ||
                Boolean(
                  (() => {
                    const ref = pdfDoc.context.getObjectRef(w.dict);
                    return ref ? pdfDoc.findPageForAnnotationRef(ref) : undefined;
                  })(),
                );
              if (!hasPage) return false;
              const normalAp = w.AP()?.get(PDFName.of("N"));
              if (normalAp instanceof PDFDict && (field instanceof PDFCheckBox || field instanceof PDFRadioGroup)) {
                const val = field.acroField.getValue();
                const ref = (val ? normalAp.get(val) : undefined) ?? normalAp.get(PDFName.of("Off"));
                return ref instanceof PDFRef;
              }
              return normalAp instanceof PDFRef;
            }, false),
          );
        if (!valid) {
          safeRemoveField(pdfDoc, form, field);
        }
      }
      try {
        form.flatten({ updateFieldAppearances: false });
      } catch {
        // Ignore
      }
    }
  }
}
