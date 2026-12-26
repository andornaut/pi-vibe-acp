/**
 * Projects Pi tools into MCP-safe bridge definitions.
 *
 * Adapted from pi-agy's provider-tools: MCP names are sanitized, schemas are
 * normalized to an object root, and the delegation tool is excluded so the
 * model cannot call back into itself.
 */

export interface BridgeToolDef {
  /** MCP tool name advertised by this server. */
  name: string;
  /** Real Pi tool name, used for the shadow toolCall Pi executes. */
  piName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ProviderToolSource {
  name: string;
  description?: string;
  parameters?: unknown;
}

export const POLL_TOOL_NAME = "bridge_poll_result";
export const RESERVED_BRIDGE_TOOL_NAMES: ReadonlySet<string> = new Set([
  POLL_TOOL_NAME,
]);

const MAX_BRIDGED_TOOLS = 100;

function toSafeBridgeName(name: string): string {
  const safe = name
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return safe || "tool";
}

function isBridgableToolName(name: string): boolean {
  const lowered = name.toLowerCase();
  if (
    lowered === "vibe" ||
    lowered.startsWith("vibe_") ||
    lowered.startsWith("vibe-")
  ) {
    return false;
  }
  return true;
}

function jsonClone(value: unknown): Record<string, unknown> | undefined {
  try {
    const cloned: unknown = JSON.parse(JSON.stringify(value));
    if (cloned && typeof cloned === "object" && !Array.isArray(cloned)) {
      return cloned as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const EMPTY_INPUT_SCHEMA = { type: "object", properties: {} } as const;

function isObjectSchema(value: Record<string, unknown>): boolean {
  return (
    value.type === "object" &&
    typeof value.properties === "object" &&
    value.properties !== null
  );
}

export function normalizeBridgeInputSchema(
  value: unknown,
): Record<string, unknown> {
  const cloned = jsonClone(value);
  if (!cloned) {
    return { ...EMPTY_INPUT_SCHEMA };
  }
  const normalized = unwrapRootComposition(cloned, 0);
  if (normalized) {
    return normalized;
  }
  if (cloned.type === "object") {
    return {
      ...cloned,
      properties:
        typeof cloned.properties === "object" &&
        cloned.properties !== null &&
        !Array.isArray(cloned.properties)
          ? cloned.properties
          : {},
    };
  }
  return { ...EMPTY_INPUT_SCHEMA };
}

function unwrapRootComposition(
  schema: Record<string, unknown>,
  depth: number,
): Record<string, unknown> | undefined {
  if (depth > 8) {
    return undefined;
  }
  if (isObjectSchema(schema)) {
    return schema;
  }
  const merge = (branches: unknown[]): Record<string, unknown> | undefined => {
    const properties: Record<string, unknown> = {};
    const required = new Set<string>();
    for (const branch of branches) {
      const record = jsonClone(branch);
      if (!record || !isObjectSchema(record)) {
        return undefined;
      }
      for (const key of Object.keys(record)) {
        if (key !== "type" && key !== "properties" && key !== "required") {
          return undefined;
        }
      }
      for (const key of Object.keys(
        record.properties as Record<string, unknown>,
      )) {
        if (Object.hasOwn(properties, key)) {
          return undefined;
        }
      }
      Object.assign(properties, record.properties as Record<string, unknown>);
      if (Array.isArray(record.required)) {
        for (const key of record.required) {
          if (typeof key === "string") {
            required.add(key);
          }
        }
      }
    }
    return {
      type: "object",
      properties,
      ...(required.size > 0 ? { required: [...required] } : {}),
    };
  };
  if (Array.isArray(schema.allOf)) {
    const merged = merge(schema.allOf);
    if (merged) {
      return merged;
    }
  }
  for (const key of ["oneOf", "anyOf"] as const) {
    const branches = schema[key];
    if (!Array.isArray(branches)) {
      continue;
    }
    const concrete = branches.filter((branch) => {
      const record = jsonClone(branch);
      return !(record && record.type === "null");
    });
    if (concrete.length !== 1) {
      continue;
    }
    const only = jsonClone(concrete[0]);
    if (!only) {
      continue;
    }
    const unwrapped = unwrapRootComposition(only, depth + 1);
    if (unwrapped) {
      return unwrapped;
    }
  }
  return undefined;
}

function freeReservedName(
  base: string,
  seenNames: ReadonlySet<string>,
  reserved: ReadonlySet<string>,
): string {
  const taken = (candidate: string) =>
    seenNames.has(candidate) || reserved.has(candidate);
  let candidate = `${base}_pi`;
  let suffix = 2;
  while (taken(candidate)) {
    candidate = `${base}_pi${suffix++}`;
  }
  return candidate;
}

/**
 * Project Pi tools into bridge definitions. Sorted by advertised name so a
 * permutation of the same set does not change the fingerprint or prompt cache.
 */
export function projectBridgeTools(
  sources: readonly ProviderToolSource[],
): BridgeToolDef[] {
  const defs: BridgeToolDef[] = [];
  const seenNames = new Set<string>();
  const seenPiNames = new Set<string>();
  for (const source of sources) {
    if (defs.length >= MAX_BRIDGED_TOOLS) {
      break;
    }
    if (typeof source.name !== "string" || !isBridgableToolName(source.name)) {
      continue;
    }
    if (seenPiNames.has(source.name)) {
      continue;
    }
    const safe = toSafeBridgeName(source.name);
    if (seenNames.has(safe)) {
      continue;
    }
    const name = RESERVED_BRIDGE_TOOL_NAMES.has(safe)
      ? freeReservedName(safe, seenNames, RESERVED_BRIDGE_TOOL_NAMES)
      : safe;
    if (RESERVED_BRIDGE_TOOL_NAMES.has(name)) {
      continue;
    }
    const inputSchema = normalizeBridgeInputSchema(source.parameters);
    seenPiNames.add(source.name);
    seenNames.add(name);
    defs.push({
      name,
      piName: source.name,
      description:
        typeof source.description === "string" && source.description.trim()
          ? source.description.trim().slice(0, 500)
          : `Pi tool ${source.name}`,
      inputSchema,
    });
  }
  return defs.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
}

export function bridgeToolsFingerprint(
  tools: readonly BridgeToolDef[],
): string {
  const canonical = JSON.stringify(
    tools.map((tool) => [
      tool.name,
      tool.piName,
      tool.description,
      tool.inputSchema,
    ]),
  );
  let hash = 5381;
  for (let i = 0; i < canonical.length; i++) {
    hash = ((hash << 5) + hash + canonical.charCodeAt(i)) | 0;
  }
  return `n${tools.length}-h${(hash >>> 0).toString(16)}`;
}
