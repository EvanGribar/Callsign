import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export default defineConfig({
  resolve: { alias: { lib: here("./lib"), components: here("./components") } },
  test: { include: ["components/**/*.callsign.test.ts"] },
});
