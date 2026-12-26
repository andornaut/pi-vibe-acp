/**
 * Folder of the bundled `pi-bridge.toml`, set by the host: a bundled copy of this code cannot find
 * it by its own path.
 */
let bundled: string | undefined;

export function setBundledAgentDir(dir: string): void {
  bundled = dir;
}

/** `dir`, else the host's bundled folder. */
export function bridgeAgentDir(dir?: string): string {
  const found = dir ?? bundled;
  if (!found) {
    throw new Error("pi-vibe-acp: no agent folder is set for bridge-only mode");
  }
  return found;
}
