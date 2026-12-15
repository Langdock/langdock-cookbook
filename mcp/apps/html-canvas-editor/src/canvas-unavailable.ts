export type CanvasUnavailableCode = "expired" | "not_found";

export function isCanvasUnavailableCode(value: unknown): value is CanvasUnavailableCode {
  return value === "expired" || value === "not_found";
}

export class CanvasUnavailableError extends Error {
  constructor(readonly code: CanvasUnavailableCode, message = code === "expired"
    ? "This canvas has expired."
    : "This canvas is no longer available.") {
    super(message);
    this.name = "CanvasUnavailableError";
  }
}
