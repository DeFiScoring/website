/** Read a JSON request within a byte budget, including chunked requests. */
export async function readBoundedJson(request, maxBytes) {
  if (!request.body) return { ok: false, reason: 'invalid_json' };
  const reader = request.body.getReader();
  const buffer = new Uint8Array(maxBytes);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        // A stalled upstream cancellation must not delay the refusal.
        void reader.cancel().catch(() => {});
        return { ok: false, reason: 'too_large' };
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'invalid_json' };
  } finally {
    reader.releaseLock();
  }
}
