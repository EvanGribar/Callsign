// Bundle-size measurement: what a consumer's bundler ships when it imports a given name.
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { rolldown } from "rolldown";

export const ENTRIES = [
  ["@callsign/runtime", ["identify", "getErrorCode"]],
  ["@callsign/runtime", ["identify", "getErrorCode", "findErrorCode", "isIdentified", "createIncidentId"]],
  ["@callsign/runtime/http", ["toProblemDetails", "problemResponse"]],
  ["@callsign/runtime/next", ["withCallsign"]],
  ["@callsign/runtime/next", ["exposeErrorCode", "parseErrorDigest"]],
  ["@callsign/runtime/next", ["identify"]],
  ["@callsign/runtime/next/client", ["readErrorReport"]],
  ["@callsign/runtime/express", ["callsignErrorHandler"]],
  ["@callsign/runtime/hono", ["callsignErrorHandler"]],
  ["@callsign/runtime/fastify", ["callsignErrorHandler"]],
  ["@callsign/runtime/observability", ["sentryIntegration"]],
  ["@callsign/runtime/observability", ["recordSpanError"]],
  ["@callsign/runtime/observability", ["pinoLogFormatter"]],
  ["@callsign/runtime/observability", ["errorAttributes"]],
];

const label = ([spec, names]) => `${spec.replace("@callsign/runtime", "") || "."} { ${names.join(", ")} }`;

/** Bundle each entry as a consumer would (tree-shaken ESM, minified) and report bytes. */
export async function measureBundles(runtimeDir) {
  const work = mkdtempSync(join(tmpdir(), "callsign-size-"));
  const esm = join(runtimeDir, "dist", "esm");
  const alias = {
    "@callsign/runtime/http": join(esm, "http.js"),
    "@callsign/runtime/next/client": join(esm, "next-client.js"),
    "@callsign/runtime/next": join(esm, "next.js"),
    "@callsign/runtime/express": join(esm, "express.js"),
    "@callsign/runtime/hono": join(esm, "hono.js"),
    "@callsign/runtime/fastify": join(esm, "fastify.js"),
    "@callsign/runtime/observability": join(esm, "observability.js"),
    "@callsign/runtime": join(esm, "index.js"),
  };
  const out = [];
  try {
    for (const [i, entry] of ENTRIES.entries()) {
      const [spec, names] = entry;
      const input = join(work, `entry${i}.mjs`);
      // Reference every name so the bundler cannot drop it, but import nothing else.
      writeFileSync(input, `import { ${names.join(", ")} } from "${spec}";\nglobalThis.__sink = [${names.join(", ")}];\n`);
      const bundle = await rolldown({ input, resolve: { alias }, platform: "browser", logLevel: "silent" });
      const { output } = await bundle.generate({ format: "esm", minify: true });
      await bundle.close();
      const code = Buffer.from(output[0].code);
      out.push({
        entry: label(entry),
        minified: code.length,
        gzip: gzipSync(code, { level: 9 }).length,
        brotli: brotliCompressSync(code).length,
      });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return out;
}

/** Size of the published files: everything under dist/ except sourcemaps and type declarations. */
export function measureDist(runtimeDir) {
  const result = {};
  for (const format of ["esm", "cjs"]) {
    const dir = join(runtimeDir, "dist", format);
    let total = 0;
    let gz = 0;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".js")) continue;
      const buf = readFileSync(join(dir, f));
      total += buf.length;
      gz += gzipSync(buf, { level: 9 }).length;
    }
    result[format] = { bytes: total, gzip: gz };
  }
  return result;
}
