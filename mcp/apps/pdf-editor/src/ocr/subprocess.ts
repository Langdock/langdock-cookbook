import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const SUBPROCESS_TIMEOUT_MS = 30_000;
export const AVAILABILITY_TIMEOUT_MS = 5_000;

export async function runBinary(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(cmd, args, {
    timeout: opts.timeoutMs ?? SUBPROCESS_TIMEOUT_MS,
    env: opts.env ?? process.env,
    maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
    encoding: "utf8",
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}
