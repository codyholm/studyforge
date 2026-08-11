import { handleProxyRequest } from './handler.js';
import type { DebugCaptureChunk } from './debug-capture.js';
import type { ExecutionContext, MessageBatch, ProxyEnv } from './types.js';

// Re-exported so wrangler's `class_name = "DeviceGuardDO"` binding
// (wrangler.toml) resolves against this module's exports.
export { DeviceGuardDO } from './device-guard-do.js';

export default {
  async fetch(request: Request, env: ProxyEnv, ctx: ExecutionContext) {
    return handleProxyRequest(request, env, ctx);
  },
  queue(batch: MessageBatch<DebugCaptureChunk>) {
    for (const message of batch.messages) {
      const write = message.body.severity === 'error' ? console.error : console.log;
      write(message.body);
      message.ack();
    }
  },
};
