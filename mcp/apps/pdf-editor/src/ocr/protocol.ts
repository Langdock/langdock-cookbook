import type { PageRecognition, PageTask } from "./types.ts";
import type { PpOcrFiles } from "./ppocr/engine.ts";

/** Parent -> worker. */
export type ToWorker =
  | { type: "init"; files: PpOcrFiles; threads: number; fontPath: string }
  | { type: "page"; id: number; task: PageTask }
  | { type: "exit" };

/** Worker -> parent. */
export type FromWorker =
  | { type: "ready"; rssMb: number }
  | { type: "result"; id: number; recognition: PageRecognition; rssMb: number; ms: number }
  | { type: "error"; id?: number; message: string };
