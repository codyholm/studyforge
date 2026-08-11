import { describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import type { DebugCaptureChunk } from '../debug-capture.js';
import type { MessageBatch, QueueMessage } from '../types.js';

function message(body: DebugCaptureChunk) {
  const ack = vi.fn();
  return {
    value: {
      id: `${body.captureId}:${body.chunkIndex}`,
      timestamp: new Date(),
      body,
      attempts: 1,
      retry: vi.fn(),
      ack,
    } satisfies QueueMessage<DebugCaptureChunk>,
    ack,
  };
}

function batch(messages: QueueMessage<DebugCaptureChunk>[]): MessageBatch<DebugCaptureChunk> {
  return {
    messages,
    queue: 'studyforge-ai-debug-logs',
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  };
}

describe('AI debug log queue consumer', () => {
  it('writes and acknowledges one queued capture chunk', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const queued = message({
      event: 'ai_debug_capture',
      captureId: 'request-1:request',
      captureAttemptId: 'request-1',
      requestId: 'request-1',
      phase: 'request',
      severity: 'log',
      chunkIndex: 0,
      chunkCount: 1,
      payloadJsonChunk: '{"kind":"ai-request"}',
    });

    worker.queue(batch([queued.value]));

    expect(logSpy).toHaveBeenCalledWith(queued.value.body);
    expect(queued.ack).toHaveBeenCalledOnce();
  });

  it('does not acknowledge a chunk when Workers Logs throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('Workers Logs unavailable');
    });
    const queued = message({
      event: 'ai_debug_capture',
      captureId: 'request-1:outcome',
      captureAttemptId: 'request-1',
      requestId: 'request-1',
      phase: 'outcome',
      severity: 'error',
      chunkIndex: 0,
      chunkCount: 1,
      payloadJsonChunk: '{"kind":"ai-outcome"}',
    });

    expect(() => worker.queue(batch([queued.value]))).toThrow('Workers Logs unavailable');
    expect(queued.ack).not.toHaveBeenCalled();
  });
});
