import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A Vibe home private to this test process.
 *
 * Claims live under the Vibe home, so a test that claims a session without
 * redirecting it would write into the developer's own `~/.vibe` and could even
 * collide with a real Pi process running there. The resolution is lazy, so
 * setting the variable here is enough as long as nothing claims before this
 * module is loaded; each claiming test file imports it first.
 */
export const TEST_VIBE_HOME = mkdtempSync(join(tmpdir(), "pi-vibe-acp-home-"));
process.env.VIBE_HOME = TEST_VIBE_HOME;

process.on("exit", () => {
  try {
    rmSync(TEST_VIBE_HOME, { recursive: true, force: true });
  } catch {
    // A leftover scratch directory is not worth failing a run over.
  }
});
