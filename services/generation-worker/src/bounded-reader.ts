/**
 * Canonical bounded stream-reader shell for the byte-capped reader loops in the
 * AI proxy worker.
 *
 * This extracts ONLY the read / track / cancel / collect mechanics that were
 * duplicated across `readResponseTextWithLimit` (source-utils.ts),
 * `readRequestTextWithByteLimit` (handler.ts) and `readStreamedResponseText`
 * (search/synthetic.ts). Each of those call sites keeps its own no-body guard,
 * content-length pre-check, text decoding, and — crucially — its own
 * success/failure convention (`{ ok, text }` union / `string | Response` /
 * throw-with-snippet). The helper returns a convention-free result so the sites
 * layer their existing shaping on top with zero behavior change.
 *
 * Overflow semantics: a chunk that would push the running total past `maxBytes`
 * is discarded (not partially kept), the reader is cancelled, and
 * `overflowed: true` is returned. This matches the three discard-on-overflow
 * sites exactly — both the post-add sites (`readResponseTextWithLimit`,
 * `readStreamedResponseText`) and the pre-add site (`readRequestTextWithByteLimit`)
 * trigger overflow on the identical condition (cumulative-including-this-chunk >
 * maxBytes) and collect the identical chunk set, so a single pre-add check here
 * is observably byte-for-byte equivalent to all three.
 *
 * NOT built on this helper: `readResponsePrefix` (source-utils.ts). It uses
 * truncate-to-fit semantics (it slices the overflowing chunk and keeps the
 * fitting prefix) plus a two-stage `reader.cancel()` sequence and never signals
 * failure — a fundamentally different collection strategy. Folding it in would
 * require a second overflow mode and would contort this API, so it intentionally
 * stays on its own local loop.
 */

export interface BoundedReadResult {
  /** Chunks collected before overflow; the overflowing chunk is discarded. */
  chunks: Uint8Array[];
  /** Total bytes across `chunks`; never exceeds `maxBytes`. */
  totalBytes: number;
  /** True when a chunk would have pushed the running total past `maxBytes`. */
  overflowed: boolean;
}

export interface BoundedReadOptions {
  /** Inclusive byte cap. Overflow triggers when a chunk would push past this. */
  maxBytes: number;
  /**
   * Controls the `reader.cancel()` variant used on overflow.
   * - `true` (default): `await reader.cancel().catch(() => undefined)` —
   *   rejections are swallowed. Matches source-utils.ts / handler.ts.
   * - `false`: `await reader.cancel()` bare — a rejection propagates before the
   *   caller can shape its error. Matches search/synthetic.ts.
   */
  guardCancel?: boolean;
}

/**
 * Reads from `reader`, tracking bytes, until the stream ends or a chunk would
 * exceed `maxBytes`. On overflow the offending chunk is discarded, the reader is
 * cancelled (per `guardCancel`), and `overflowed: true` is returned.
 */
export async function readBoundedStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: BoundedReadOptions,
): Promise<BoundedReadResult> {
  const { maxBytes, guardCancel = true } = options;
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    if (!value || value.byteLength === 0) {
      continue;
    }

    if (totalBytes + value.byteLength > maxBytes) {
      if (guardCancel) {
        await reader.cancel().catch(() => undefined);
      } else {
        await reader.cancel();
      }
      return { chunks, totalBytes, overflowed: true };
    }

    chunks.push(value);
    totalBytes += value.byteLength;
  }

  return { chunks, totalBytes, overflowed: false };
}

/** Flattens collected chunks into a single contiguous `Uint8Array`. */
export function concatChunks(chunks: Uint8Array[], totalBytes?: number): Uint8Array {
  const size = totalBytes ?? chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
