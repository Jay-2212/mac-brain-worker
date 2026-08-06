// Test-only stub for the `cloudflare:workers` runtime module, aliased in
// vitest.config.js so src/index.js can be imported under plain Node. Real
// deployments use the actual workerd-provided module; this only needs to
// satisfy the shape src/index.js relies on: a constructable base class that
// exposes `this.env`.
export class WorkflowEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
