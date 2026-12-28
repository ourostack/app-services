import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      miniflare: {
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        d1Databases: ["DB"],
        // The tables an app gets from the template.
        bindings: { TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "template/migrations")) },
      },
    })),
  ],
  test: {
    include: ["server/test/*.test.ts"],
    setupFiles: ["./server/test/apply-migrations.ts"],
    testTimeout: 30_000,
  },
});
