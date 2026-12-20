import type { LoadedConfig } from "./config.js";
import { emptyRegistry, loadRegistry, registryPath, type Registry, type RegistryEntry } from "./registry.js";
import { toPosix } from "./util.js";

function readRegistryOrEmpty(loaded: LoadedConfig): Registry {
  return loadRegistry(registryPath(loaded.root, loaded.config.registry)) ?? emptyRegistry(loaded.config.namespace);
}

export interface ListEntry extends RegistryEntry {
  code: string;
}

export interface ListFilter {
  status?: "active" | "retired";
  file?: string;
  search?: string;
  symbol?: string;
  kind?: string;
  limit?: number;
}

export function list(loaded: LoadedConfig, filter: ListFilter = {}): ListEntry[] {
  const registry = readRegistryOrEmpty(loaded);
  const prefix = filter.file === undefined ? undefined : toPosix(filter.file).replace(/^\.\//, "");
  const search = filter.search === undefined || filter.search.length === 0 ? undefined : filter.search.toLowerCase();
  const symbol = filter.symbol === undefined || filter.symbol.length === 0 ? undefined : filter.symbol.toLowerCase();
  const kind = filter.kind === undefined || filter.kind.length === 0 ? undefined : filter.kind.toLowerCase();
  const entries = Object.keys(registry.errors)
    .sort()
    .map((code) => ({ code, ...registry.errors[code]! }))
    .filter((e) => !filter.status || e.status === filter.status)
    .filter((e) => !prefix || e.file.startsWith(prefix))
    .filter((e) => !symbol || (e.symbol?.toLowerCase().includes(symbol) ?? false))
    .filter((e) => !kind || (e.kind !== null && e.kind.toLowerCase() === kind))
    .filter(
      (e) =>
        !search ||
        [e.code, e.file, e.symbol, e.kind, e.message].some(
          (v) => typeof v === "string" && v.toLowerCase().includes(search),
        ),
    );
  return filter.limit === undefined ? entries : entries.slice(0, filter.limit);
}
