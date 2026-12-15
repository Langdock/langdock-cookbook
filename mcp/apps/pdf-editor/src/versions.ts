export type Source = "user" | "agent" | "import" | "ui-action";
type Versioned = { supersededBy?: string; id?: string; version: number; lastEditedBy: Source; lastEditedClientId?: string; updatedAt: string };
export type RollbackOptions = { steps?: number; targetVersion?: number; clientId?: string };
export type VersionEvent = { supersededBy?: string; gone?: boolean; docId: string; version: number; source: Source; clientId?: string; updatedAt: string };
export class VersionConflictError<T extends Versioned = Versioned> extends Error {
  constructor(
    public currentVersion: number,
    public doc: T,
  ) {
    super(`Document changed (now version ${currentVersion}).`);
  }
}
export class MissingVersionError extends Error {
  constructor(public currentVersion: number) {
    super("Pass the current baseVersion before saving.");
  }
}
export function checkVersion(doc: Versioned, expected?: number, required = true) {
  if (!required && expected === undefined) return;
  if (!Number.isSafeInteger(expected)) throw new MissingVersionError(doc.version);
  if (expected !== doc.version) throw new VersionConflictError(doc.version, structuredClone(doc));
}
export function clientId(value: unknown) {
  return typeof value === "string" && /^[\w-]{1,64}$/.test(value) ? value : undefined;
}
// Stored documents are immutable. Keep references, including shared PDF buffers,
// and charge history against the same eviction budget as the live entry.
export class Versions<T extends Versioned> {
  private history: { doc: T; source?: Uint8Array; size: number }[] = [];
  private listeners = new Set<(event: VersionEvent) => void>();
  private lastPoll = -Infinity;
  touchViewer() {
    this.lastPoll = Date.now();
  }
  hasActiveViewer() {
    return this.listeners.size > 0 || Date.now() - this.lastPoll < 20_000;
  }
  subscribe(fn: (event: VersionEvent) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  dispose(doc: T) {
    this.history.length = 0;
    this.emit(doc, true);
    this.listeners.clear();
  }
  emit(doc: T, gone = false) {
    for (const fn of this.listeners) {
      try {
        fn({
          ...(gone ? { gone } : { supersededBy: doc.supersededBy }),
          docId: doc.id!,
          version: doc.version,
          source: doc.lastEditedBy,
          clientId: doc.lastEditedClientId,
          updatedAt: doc.updatedAt,
        });
      } catch {
        /* a disconnected client cannot invalidate a completed write */
      }
    }
  }
  push(doc: T, source?: Uint8Array) {
    this.history.push({ doc, source, size: Buffer.byteLength(JSON.stringify(doc)) });
    if (this.history.length > 20) this.history.shift();
  }
  bytes(current: Uint8Array | undefined, remaining: number) {
    const seen = new Set([current]);
    let total = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const { source, size } = this.history[i]!;
      const cost = size + (source && !seen.has(source) ? source.byteLength : 0);
      if (total + cost > remaining) {
        this.history.splice(0, i + 1);
        break;
      }
      total += cost;
      seen.add(source);
    }
    return total;
  }
  restore(current: T, expected: number, opts: RollbackOptions) {
    checkVersion(current, expected);
    if (opts.steps !== undefined && opts.targetVersion !== undefined)
      throw new Error("Choose either steps or targetVersion.");
    if (opts.steps !== undefined && (!Number.isSafeInteger(opts.steps) || opts.steps < 1))
      throw new Error("Use a whole number of steps of at least 1.");
    if (opts.targetVersion !== undefined && (!Number.isSafeInteger(opts.targetVersion) || opts.targetVersion < 1 || opts.targetVersion >= current.version))
      throw new Error(`Choose a positive targetVersion earlier than the current version (${current.version}).`);
    const target = opts.targetVersion ?? current.version - (opts.steps ?? 1);
    const old = this.history.find((h) => h.doc.version === target);
    if (!old) throw new Error(`Version ${target} is not in the available history (up to 20 changes).`);
    return {
      doc: {
        ...old.doc,
        version: current.version + 1,
        lastEditedBy: "agent" as const,
        lastEditedClientId: clientId(opts.clientId),
        updatedAt: new Date().toISOString(),
      },
      source: old.source,
      restoredFromVersion: target,
    };
  }
}
