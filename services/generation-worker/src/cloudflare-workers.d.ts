// Ambient declaration for the `cloudflare:workers` runtime module. The repo
// deliberately carries no `@cloudflare/workers-types` dependency (see
// types.ts), so the one runtime export we need is declared structurally here.
// Kept minimal: DeviceGuardDO never reads the base-class fields.
declare module 'cloudflare:workers' {
  export class DurableObject {
    constructor(ctx: unknown, env: unknown);
  }
}
