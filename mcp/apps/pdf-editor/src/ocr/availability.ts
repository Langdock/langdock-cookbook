import { checkModels, onnxRuntimeResolvable } from "./models.ts";
import type { OcrAvailability } from "./public-types.ts";
import { AVAILABILITY_TIMEOUT_MS, runBinary } from "./subprocess.ts";

export async function isOcrAvailable(): Promise<OcrAvailability> {
  const [tessResult, ppmResult, models] = await Promise.all([
    Promise.allSettled([runBinary("tesseract", ["--version"], { timeoutMs: AVAILABILITY_TIMEOUT_MS })]).then((r) => r[0]!),
    Promise.allSettled([runBinary("pdftoppm", ["-v"], { timeoutMs: AVAILABILITY_TIMEOUT_MS })]).then((r) => r[0]!),
    checkModels(),
  ]);

  const pdftoppmOk = ppmResult.status === "fulfilled";

  let ppocrReason: string | undefined;
  if (!models.ok) ppocrReason = models.reason;
  else if (!onnxRuntimeResolvable()) ppocrReason = "onnxruntime-node is not installed";

  let tesseractVersion: string | undefined;
  let languages: string[] = [];
  if (tessResult.status === "fulfilled") {
    const versionOutput = `${tessResult.value.stdout}\n${tessResult.value.stderr}`;
    tesseractVersion = versionOutput.match(/tesseract\s+v?([^\s\r\n]+)/i)?.[1];
    if (tesseractVersion) {
      try {
        const langsOut = await runBinary("tesseract", ["--list-langs"], { timeoutMs: AVAILABILITY_TIMEOUT_MS });
        languages = `${langsOut.stdout}\n${langsOut.stderr}`
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !line.startsWith("List of available languages") && line !== "osd");
      } catch {
        languages = [];
      }
    }
  }

  const ppocrOk = ppocrReason === undefined;
  return {
    available: Boolean(pdftoppmOk && (ppocrOk || tesseractVersion)),
    tesseractVersion,
    pdftoppm: pdftoppmOk,
    languages,
    engine: ppocrOk ? "ppocr" : tesseractVersion ? "tesseract" : undefined,
    ...(ppocrReason ? { ppocrUnavailableReason: ppocrReason } : {}),
  };
}
