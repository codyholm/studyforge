import { handleProxyRequest } from './handler.js';
import type { ExecutionContext, ProxyEnv } from './types.js';

// Re-exported so wrangler's `class_name = "DeviceGuardDO"` binding
// (wrangler.toml) resolves against this module's exports.
export { DeviceGuardDO } from './device-guard-do.js';

export default {
  async fetch(request: Request, env: ProxyEnv, ctx: ExecutionContext) {
    return handleProxyRequest(request, env, ctx);
  },
};
