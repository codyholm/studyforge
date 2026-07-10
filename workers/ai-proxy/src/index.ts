import { handleProxyRequest } from './handler.js';
import type { ExecutionContext, ProxyEnv } from './types.js';

export default {
  async fetch(request: Request, env: ProxyEnv, ctx: ExecutionContext) {
    return handleProxyRequest(request, env, ctx);
  },
};
