import { describe, it, expect, vi } from 'vitest';
import { concatChunks, readBoundedStream } from '../bounded-reader.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type StreamHandle = {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  cancel: ReturnType<typeof vi.fn>;
};

/**
 * Builds a real ReadableStream (matching the strongest existing worker test,
 * search.test.ts:249-270) whose underlying `cancel` is a spy. Non-overflow
 * tests must pass `close: true` so the reader eventually reports `done`;
 * overflow tests leave the stream open so the shell's `reader.cancel()` reaches
 * the spy (a closed stream would make cancel a no-op).
 */
function makeStream(
  chunks: Uint8Array[],
  options: { close?: boolean; cancel?: () => void } = {},
): StreamHandle {
  const cancel = vi.fn(options.cancel);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      if (options.close) {
        controller.close();
      }
    },
    cancel,
  });
  return { reader: stream.getReader(), cancel };
}

describe('readBoundedStream', () => {
  it('collects every chunk when the total stays under the limit', async () => {
    const { reader, cancel } = makeStream(
      [encoder.encode('abc'), encoder.encode('de')],
      { close: true },
    );

    const result = await readBoundedStream(reader, { maxBytes: 10 });

    expect(result.overflowed).toBe(false);
    expect(result.totalBytes).toBe(5);
    expect(decoder.decode(concatChunks(result.chunks, result.totalBytes))).toBe('abcde');
    expect(cancel).not.toHaveBeenCalled();
  });

  it('collects everything when the total is exactly at the limit (no overflow)', async () => {
    const { reader, cancel } = makeStream(
      [encoder.encode('ab'), encoder.encode('cde')],
      { close: true },
    );

    const result = await readBoundedStream(reader, { maxBytes: 5 });

    expect(result.overflowed).toBe(false);
    expect(result.totalBytes).toBe(5);
    expect(decoder.decode(concatChunks(result.chunks))).toBe('abcde');
    expect(cancel).not.toHaveBeenCalled();
  });

  it('overflows on the boundary+1 byte, discards the offending chunk, and cancels', async () => {
    const { reader, cancel } = makeStream([new Uint8Array(5).fill(97), new Uint8Array(1).fill(98)]);

    const result = await readBoundedStream(reader, { maxBytes: 5 });

    expect(result.overflowed).toBe(true);
    // Only the 5-byte fitting chunk is kept; the overflowing 1-byte chunk is dropped.
    expect(result.totalBytes).toBe(5);
    expect(decoder.decode(concatChunks(result.chunks, result.totalBytes))).toBe('aaaaa');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('skips empty (zero-length) chunks without affecting output or byte count', async () => {
    const { reader, cancel } = makeStream(
      [encoder.encode('ab'), new Uint8Array(0), encoder.encode('cd')],
      { close: true },
    );

    const result = await readBoundedStream(reader, { maxBytes: 10 });

    expect(result.overflowed).toBe(false);
    expect(result.totalBytes).toBe(4);
    expect(decoder.decode(concatChunks(result.chunks))).toBe('abcd');
    expect(cancel).not.toHaveBeenCalled();
  });

  it('returns an empty, non-overflowed result for an empty stream', async () => {
    const { reader, cancel } = makeStream([], { close: true });

    const result = await readBoundedStream(reader, { maxBytes: 5 });

    expect(result.overflowed).toBe(false);
    expect(result.totalBytes).toBe(0);
    expect(result.chunks).toEqual([]);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('awaits an unguarded cancel on overflow when guardCancel is false (synthetic mode)', async () => {
    const { reader, cancel } = makeStream([new Uint8Array(6), new Uint8Array(1)]);

    const result = await readBoundedStream(reader, { maxBytes: 6, guardCancel: false });

    expect(result.overflowed).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('swallows a cancel() rejection on overflow when guardCancel defaults to true', async () => {
    const { reader, cancel } = makeStream([new Uint8Array(6), new Uint8Array(1)], {
      cancel: () => {
        throw new Error('cancel failed');
      },
    });

    const result = await readBoundedStream(reader, { maxBytes: 6 });

    expect(result.overflowed).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('propagates a cancel() rejection on overflow when guardCancel is false', async () => {
    const { reader, cancel } = makeStream([new Uint8Array(6), new Uint8Array(1)], {
      cancel: () => {
        throw new Error('cancel failed');
      },
    });

    await expect(
      readBoundedStream(reader, { maxBytes: 6, guardCancel: false }),
    ).rejects.toThrow('cancel failed');
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('concatChunks', () => {
  it('flattens multiple chunks into one contiguous buffer', () => {
    const bytes = concatChunks([encoder.encode('foo'), encoder.encode('bar')]);
    expect(decoder.decode(bytes)).toBe('foobar');
    expect(bytes.byteLength).toBe(6);
  });

  it('uses the provided totalBytes hint when given', () => {
    const chunks = [encoder.encode('ab'), encoder.encode('cd')];
    const bytes = concatChunks(chunks, 4);
    expect(decoder.decode(bytes)).toBe('abcd');
  });

  it('returns an empty buffer for no chunks', () => {
    expect(concatChunks([]).byteLength).toBe(0);
  });
});
