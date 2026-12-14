import path from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Vitest configuration of the performance harness ONLY (tests/perf/baseline.perf.ts). It is not picked up by `pnpm test`
 * or `pnpm test:db` (their configs include other files). It resolves the same `@/` and `server-only` aliases as the
 * repo's own configs so the application modules can be imported as they are. `@/` points at PERF_SRC (the frozen copy of
 * the committed code that scripts/perf/run.mjs makes) when set, else at the working tree's src. Run through
 * `node scripts/perf/run.mjs`.
 */
const root = path.resolve(__dirname, "../..");
const src = process.env.PERF_SRC ? path.resolve(process.env.PERF_SRC) : path.resolve(root, "src");

export default defineConfig({
  root,
  resolve: {
    alias: {
      "@": src,
      "server-only": path.resolve(root, "tests/support/server-only.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/perf/**/*.perf.ts"],
    fileParallelism: false,
    testTimeout: 6 * 3600 * 1000,
    hookTimeout: 600_000,
    reporters: ["default"],
  },
});
