import { readFileSync } from "node:fs";
import { join } from "node:path";

type ModelLookup<T> = (modelId: string) => T | undefined;
export type ModelVisionLookup = ModelLookup<boolean>;
export type ModelWindowLookup = ModelLookup<number>;

const UNKNOWN = (): undefined => undefined;

/**
 * Read Vibe's per-model `capabilities.vision` metadata without changing it.
 *
 * ACP advertises image support once for the whole runtime, not once per model.
 * Vibe's own catalog is the per-model source. Missing, unreadable or malformed
 * metadata means "unknown" and is not advertised as image support. Exact ids
 * win over aliases, conflicting claims stay unknown, and an account-keyed cache
 * with multiple accounts is ambiguous rather than merged across principals.
 */
export function readModelCatalogVision(vibeHome: string): ModelVisionLookup {
  return parseModelCatalogVision(readCatalogText(vibeHome));
}

/**
 * Read each model's context window (`max_context_length`) from the same catalog, under the same rules.
 *
 * ACP does not carry the window: the `size` of Vibe's `usage_update` is its compaction threshold.
 */
export function readModelCatalogWindows(vibeHome: string): ModelWindowLookup {
  return parseModelCatalogWindows(readCatalogText(vibeHome));
}

export function parseModelCatalogVision(text: string): ModelVisionLookup {
  return parseCatalog(text, (entry) => readVision(entry.capabilities));
}

export function parseModelCatalogWindows(text: string): ModelWindowLookup {
  return parseCatalog(text, (entry) => readWindow(entry.max_context_length));
}

function readCatalogText(vibeHome: string): string {
  try {
    return readFileSync(join(vibeHome, "model_catalog_cache.json"), "utf8");
  } catch {
    return "";
  }
}

function parseCatalog<T>(
  text: string,
  read: (entry: Record<string, unknown>) => T | undefined,
): ModelLookup<T> {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return UNKNOWN;
  }

  if (hasMultipleAccountEntries(document)) {
    return UNKNOWN;
  }
  const containers = catalogContainers(document);
  // Without the active account's cache key, merging several principals could
  // attribute one account's capabilities to another. Direct option metadata
  // remains usable; catalog metadata does not.
  if (containers.length !== 1) {
    return UNKNOWN;
  }

  const byId = new Map<string, T | null>();
  const byAlias = new Map<string, T | null>();
  for (const entry of catalogEntries(containers[0])) {
    const id = nonEmptyString(entry.id);
    if (id === undefined) {
      continue;
    }
    const value = read(entry);
    if (value === undefined) {
      continue;
    }
    claim(byId, id, value);
    for (const alias of aliases(entry.aliases)) {
      claim(byAlias, alias, value);
    }
  }

  return (modelId) => {
    const exact = byId.get(modelId);
    if (exact !== undefined) {
      return exact ?? undefined;
    }
    return byAlias.get(modelId) ?? undefined;
  };
}

function hasMultipleAccountEntries(document: unknown): boolean {
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    return false;
  }
  let accounts = 0;
  for (const value of Object.values(document)) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      "payload" in value
    ) {
      accounts += 1;
      if (accounts > 1) {
        return true;
      }
    }
  }
  return false;
}

function catalogContainers(document: unknown): Array<Record<string, unknown>> {
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    return [];
  }
  const containers: Array<Record<string, unknown>> = [];
  const direct = document as Record<string, unknown>;
  if (Array.isArray(direct.models)) {
    containers.push(direct);
  }
  for (const value of Object.values(document)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const payload = (value as Record<string, unknown>).payload;
    if (
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      Array.isArray((payload as Record<string, unknown>).models)
    ) {
      containers.push(payload as Record<string, unknown>);
    }
  }
  return containers;
}

function catalogEntries(
  container: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  const models = container.models;
  if (!Array.isArray(models)) {
    return entries;
  }
  for (const model of models) {
    if (model && typeof model === "object" && !Array.isArray(model)) {
      entries.push(model as Record<string, unknown>);
    }
  }
  return entries;
}

function readVision(capabilities: unknown): boolean | undefined {
  if (
    !capabilities ||
    typeof capabilities !== "object" ||
    Array.isArray(capabilities)
  ) {
    return undefined;
  }
  const vision = (capabilities as Record<string, unknown>).vision;
  return typeof vision === "boolean" ? vision : undefined;
}

function readWindow(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function aliases(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (alias): alias is string => nonEmptyString(alias) !== undefined,
  );
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function claim<T>(map: Map<string, T | null>, key: string, value: T): void {
  const previous = map.get(key);
  if (previous === undefined) {
    map.set(key, value);
  } else if (previous !== value) {
    map.set(key, null);
  }
}
