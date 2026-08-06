import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // src/index.js imports the real cloudflare:workers module, which only
      // exists inside workerd. This stub lets it load under plain Node for
      // unit tests without pulling in @cloudflare/vitest-pool-workers.
      'cloudflare:workers': new URL('./test/stubs/cloudflare-workers.js', import.meta.url).pathname,
    },
  },
});
