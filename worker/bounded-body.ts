export class BodyTooLarge extends Error {}

/** Read an exact byte sequence, cancel on overflow, and release the stream lock. A caller can bound each read. */
export async function readCapped(stream: ReadableStream<Uint8Array>, maxBytes: number,
  wait?: <T>(read: () => Promise<T>) => Promise<T>, exact = false): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader(), chunks: Uint8Array[] = [];
  const target = exact ? new Uint8Array(maxBytes) : undefined;
  let size = 0, finished = false;
  try {
    for (;;) {
      const part = await (wait ? wait(() => reader.read()) : reader.read());
      if (part.done) { finished = true; break; }
      const next = size + part.value.byteLength;
      if (next > maxBytes) throw new BodyTooLarge();
      if (target) target.set(part.value, size); else chunks.push(part.value);
      size = next;
    }
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (target) return target.subarray(0, size);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

export function gunzipCapped(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>, maxBytes: number, wait?: <T>(read: () => Promise<T>) => Promise<T>, exact = false) {
  return readCapped(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')), maxBytes, wait, exact);
}
