import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    // Tests spawn the CLI and git; slow CI runners (Windows, macOS) can exceed the 5s default.
    testTimeout: 30_000,
  },
});
