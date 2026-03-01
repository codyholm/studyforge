import { handleProxyRequest } from './handler.js';
import type { ProxyEnv } from './types.js';

export default {
  async fetch(request: Request, env: ProxyEnv) {
    return handleProxyRequest(request, env);
  },
};
