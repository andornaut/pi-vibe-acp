import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(
  new URL("../scripts/prepare.mjs", import.meta.url),
);

function runPrepare(dir: string, omitDev: boolean) {
  const marker = join(dir, "husky-called");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_VIBE_ACP_PREPARE_MARKER: marker,
    PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
  };
  if (omitDev) {
    env.npm_config_omit = "dev";
  } else {
    delete env.npm_config_omit;
  }
  const result = spawnSync(process.execPath, [SCRIPT], {
    env,
    encoding: "utf8",
  });
  return { marker, result };
}

test("prepare runs Husky with dev dependencies and skips it when npm omits dev", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-prepare-test-"));
  try {
    const shell = join(dir, "husky");
    writeFileSync(
      shell,
      '#!/bin/sh\nprintf called > "$PI_VIBE_ACP_PREPARE_MARKER"\n',
    );
    chmodSync(shell, 0o755);
    writeFileSync(
      join(dir, "husky.cmd"),
      '@echo off\r\necho called> "%PI_VIBE_ACP_PREPARE_MARKER%"\r\n',
    );

    const skipped = runPrepare(dir, true);
    assert.equal(
      skipped.result.status,
      0,
      skipped.result.stderr || String(skipped.result.error),
    );
    assert.equal(
      existsSync(skipped.marker),
      false,
      "prepare ran Husky without dev dependencies",
    );

    const ran = runPrepare(dir, false);
    assert.equal(
      ran.result.status,
      0,
      ran.result.stderr || String(ran.result.error),
    );
    assert.equal(
      existsSync(ran.marker),
      true,
      "prepare did not run Husky with dev dependencies",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
