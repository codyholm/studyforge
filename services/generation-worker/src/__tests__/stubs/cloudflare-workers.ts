// Vitest stand-in for the `cloudflare:workers` runtime module (aliased in
// vitest.config.ts). Only the base class shape matters: tests construct
// DeviceGuardDO directly, so super(ctx, env) must accept and discard args.
export class DurableObject<Env = unknown> {
  constructor(_ctx: unknown, _env: Env) {
    void _ctx;
    void _env;
  }
}
