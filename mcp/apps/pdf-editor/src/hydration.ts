export type FileChunk = {
  base64?: string;
  backgroundBase64?: string;
  offset: number;
  length: number;
  totalBytes: number;
  hasMore: boolean;
  version: number;
};

// Decode each chunk separately (chunk boundaries need not be multiples of 3).
// A concurrent edit invalidates the read: never splice together two versions.
export async function assembleFile(first: FileChunk, load: (offset: number) => Promise<FileChunk>) {
  const { totalBytes, version } = first;
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || totalBytes > 64 * 1024 * 1024)
    throw new Error("This file is too large to open.");
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (let part = first; ; part = await load(offset)) {
    const data = atob(part.base64 ?? part.backgroundBase64 ?? "");
    if (part.version !== version || part.totalBytes !== totalBytes || part.offset !== offset ||
        !data.length || data.length !== part.length || part.length > 4 * 1024 * 1024 ||
        offset + part.length > totalBytes || part.hasMore !== (offset + part.length < totalBytes))
      throw new Error("The file changed. Open it again.");
    for (let i = 0; i < data.length; i++) bytes[offset++] = data.charCodeAt(i);
    if (!part.hasMore) return bytes;
  }
}
