import type { D1Migration } from "cloudflare:test";
import type { Bindings } from "../src/env";

// The bindings the tests' `env` carries: wrangler.jsonc's plus what vitest.config.ts sets.
declare global {
  namespace Cloudflare {
    interface Env extends Bindings {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
export {};
