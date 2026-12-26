import "./vibe-home.js";

import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  buildStagedVibeEnv,
  resolveVibeHome,
  stageVibeHome,
} from "../extensions/lib/vibe-home.js";

test("resolveVibeHome honors VIBE_HOME, expands ~, and treats empty as unset", () => {
  const defaultHome = join(homedir(), ".vibe");
  assert.equal(resolveVibeHome({ HOME: homedir() }), defaultHome);
  assert.equal(
    resolveVibeHome({ HOME: homedir(), VIBE_HOME: "" }),
    defaultHome,
  );
  assert.equal(
    resolveVibeHome({ HOME: homedir(), VIBE_HOME: "   " }),
    defaultHome,
  );
  assert.equal(
    resolveVibeHome({ HOME: homedir(), VIBE_HOME: "~/.vibe" }),
    defaultHome,
  );
  assert.equal(
    resolveVibeHome({ HOME: "/custom/home", VIBE_HOME: "~/alt" }),
    resolve("/custom/home/alt"),
  );
  assert.equal(
    resolveVibeHome({ VIBE_HOME: "/opt/vibe-home" }),
    resolve("/opt/vibe-home"),
  );
});

test("stageVibeHome copies mutable/O_NOFOLLOW files, symlinks .env and session logs, and disposes safely", () => {
  const source = mkdtempSync(join(tmpdir(), "pi-vibe-source-home-"));
  try {
    writeFileSync(
      join(source, "config.toml"),
      'active_model = "devstral-small"\n',
    );
    writeFileSync(join(source, ".env"), "MISTRAL_API_KEY=test-placeholder\n");
    writeFileSync(join(source, "auth_mechanism.json"), '{"kind":"api_key"}\n');
    writeFileSync(join(source, "oidc_tokens.json"), '{"access_token":"tok"}\n');
    writeFileSync(
      join(source, "oidc_tokens.sealed.json"),
      '{"version":1,"entries":{"sealed":"blob"}}\n',
    );
    writeFileSync(join(source, "trusted_folders.toml"), "trusted = []\n");
    mkdirSync(join(source, "logs", "session", "sess-1"), { recursive: true });
    writeFileSync(
      join(source, "logs", "session", "sess-1", "meta.json"),
      '{"id":"sess-1"}\n',
    );

    const staged = stageVibeHome({ sourceHome: source, shareSessions: true });
    try {
      assert.notEqual(staged.path, source);
      assert.equal(staged.sourceHome, resolve(source));

      // config.toml and oidc_tokens.json must be regular files (not symlinks).
      assert.equal(lstatSync(join(staged.path, "config.toml")).isFile(), true);
      assert.equal(
        lstatSync(join(staged.path, "config.toml")).isSymbolicLink(),
        false,
      );
      assert.equal(
        lstatSync(join(staged.path, "oidc_tokens.json")).isFile(),
        true,
      );
      assert.equal(
        lstatSync(join(staged.path, "oidc_tokens.json")).isSymbolicLink(),
        false,
      );
      assert.equal(
        lstatSync(join(staged.path, "oidc_tokens.sealed.json")).isFile(),
        true,
      );
      assert.equal(
        lstatSync(
          join(staged.path, "oidc_tokens.sealed.json"),
        ).isSymbolicLink(),
        false,
      );
      assert.equal(
        readFileSync(join(staged.path, "oidc_tokens.sealed.json"), "utf8"),
        '{"version":1,"entries":{"sealed":"blob"}}\n',
      );

      // Mutating staged config.toml must leave source config.toml untouched.
      writeFileSync(
        join(staged.path, "config.toml"),
        'active_model = "other-model"\n',
      );
      assert.equal(
        readFileSync(join(source, "config.toml"), "utf8"),
        'active_model = "devstral-small"\n',
      );

      // .env and trusted_folders.toml are symlinked rather than copied.
      assert.equal(lstatSync(join(staged.path, ".env")).isSymbolicLink(), true);
      assert.equal(
        lstatSync(join(staged.path, "auth_mechanism.json")).isSymbolicLink(),
        true,
      );
      assert.equal(
        lstatSync(join(staged.path, "trusted_folders.toml")).isSymbolicLink(),
        true,
      );

      // logs/session is linked so session/load sees existing session logs.
      assert.equal(
        lstatSync(join(staged.path, "logs", "session")).isSymbolicLink(),
        true,
      );
      assert.equal(
        readFileSync(
          join(staged.path, "logs", "session", "sess-1", "meta.json"),
          "utf8",
        ),
        '{"id":"sess-1"}\n',
      );
    } finally {
      staged.dispose();
    }

    // Disposing removes the staged directory without touching any source files or session logs.
    assert.equal(existsSync(staged.path), false);
    assert.equal(
      readFileSync(join(source, ".env"), "utf8"),
      "MISTRAL_API_KEY=test-placeholder\n",
    );
    assert.equal(
      readFileSync(
        join(source, "logs", "session", "sess-1", "meta.json"),
        "utf8",
      ),
      '{"id":"sess-1"}\n',
    );
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
});

test("stageVibeHome writes back rotated token files on dispose without clobbering newer source changes", () => {
  const source = mkdtempSync(join(tmpdir(), "pi-vibe-token-writeback-"));
  try {
    const originalOidc = '{"access_token":"old","refresh_token":"r1"}\n';
    const originalMcp = '{"mcp":{"access_token":"old"}}\n';
    writeFileSync(
      join(source, "config.toml"),
      'active_model = "devstral-small"\n',
    );
    writeFileSync(join(source, "oidc_tokens.json"), originalOidc);
    writeFileSync(join(source, "mcp_oauth_tokens.json"), originalMcp);

    const staged = stageVibeHome({ sourceHome: source, shareSessions: false });
    // Vibe refreshes OIDC tokens and rotates MCP tokens in its staged store.
    writeFileSync(
      join(staged.path, "oidc_tokens.json"),
      '{"access_token":"new","refresh_token":"r2"}\n',
    );
    writeFileSync(
      join(staged.path, "mcp_oauth_tokens.json"),
      '{"mcp":{"access_token":"staged"}}\n',
    );
    // Meanwhile the source MCP token file changed elsewhere (login or another process).
    writeFileSync(
      join(source, "mcp_oauth_tokens.json"),
      '{"mcp":{"access_token":"external"}}\n',
    );
    // Model changes in the staged config must never be written back.
    writeFileSync(
      join(staged.path, "config.toml"),
      'active_model = "other-model"\n',
    );

    staged.dispose();

    assert.equal(
      readFileSync(join(source, "oidc_tokens.json"), "utf8"),
      '{"access_token":"new","refresh_token":"r2"}\n',
    );
    assert.equal(
      readFileSync(join(source, "mcp_oauth_tokens.json"), "utf8"),
      '{"mcp":{"access_token":"external"}}\n',
      "a newer source token file was clobbered",
    );
    assert.equal(
      readFileSync(join(source, "config.toml"), "utf8"),
      'active_model = "devstral-small"\n',
    );
    assert.equal(existsSync(staged.path), false);
    if (process.platform !== "win32") {
      assert.equal(
        statSync(join(source, "oidc_tokens.json")).mode & 0o777,
        0o600,
      );
    }
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
});

test("stageVibeHome copies and writes back rotated Windows sealed OIDC tokens", () => {
  const source = mkdtempSync(join(tmpdir(), "pi-vibe-sealed-writeback-"));
  try {
    const original =
      '{"version":1,"entries":{"cli-oidc:v1:sealed-tokens":"original-blob"}}\n';
    writeFileSync(join(source, "oidc_tokens.sealed.json"), original);

    const staged = stageVibeHome({ sourceHome: source, shareSessions: false });
    assert.equal(
      readFileSync(join(staged.path, "oidc_tokens.sealed.json"), "utf8"),
      original,
    );
    // Vibe refreshed the OIDC tokens and re-sealed them in its staged home.
    const rotated =
      '{"version":1,"entries":{"cli-oidc:v1:sealed-tokens":"rotated-blob"}}\n';
    writeFileSync(join(staged.path, "oidc_tokens.sealed.json"), rotated);

    staged.dispose();

    assert.equal(
      readFileSync(join(source, "oidc_tokens.sealed.json"), "utf8"),
      rotated,
    );
    assert.equal(existsSync(staged.path), false);

    // A newer sealed store written at the source meanwhile must not be clobbered.
    const baseline =
      '{"version":1,"entries":{"cli-oidc:v1:sealed-tokens":"baseline"}}\n';
    const external =
      '{"version":1,"entries":{"cli-oidc:v1:sealed-tokens":"external"}}\n';
    writeFileSync(join(source, "oidc_tokens.sealed.json"), baseline);
    const second = stageVibeHome({ sourceHome: source, shareSessions: false });
    writeFileSync(
      join(second.path, "oidc_tokens.sealed.json"),
      '{"version":1,"entries":{"cli-oidc:v1:sealed-tokens":"staged"}}\n',
    );
    writeFileSync(join(source, "oidc_tokens.sealed.json"), external);
    second.dispose();
    assert.equal(
      readFileSync(join(source, "oidc_tokens.sealed.json"), "utf8"),
      external,
    );
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
});

test("stageVibeHome stages every credential-like file in the source home", () => {
  const source = mkdtempSync(join(tmpdir(), "pi-vibe-credential-guard-"));
  try {
    const credentialFiles = [
      ".env",
      "auth_mechanism.json",
      "oidc_tokens.json",
      "oidc_tokens.sealed.json",
      "mcp_oauth_tokens.json",
    ];
    for (const name of credentialFiles) {
      writeFileSync(join(source, name), `${name}\n`);
    }
    // If Vibe adds another credential file, add it to this fixture; the test
    // then fails unless stageVibeHome copies or symlinks it.
    const credentialLike = readdirSync(source).filter((name) =>
      /^(?:\.env|auth_mechanism\.json|.*(?:oidc|oauth|token|credential|secret).*)$/i.test(
        name,
      ),
    );
    assert.deepEqual(credentialLike.sort(), [...credentialFiles].sort());

    const staged = stageVibeHome({ sourceHome: source, shareSessions: false });
    try {
      for (const name of credentialLike) {
        assert.equal(
          existsSync(join(staged.path, name)),
          true,
          `credential file ${name} was not staged`,
        );
      }
    } finally {
      staged.dispose();
    }
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
});

test("stageVibeHome skips session log link when shareSessions is false", () => {
  const source = mkdtempSync(join(tmpdir(), "pi-vibe-probe-source-"));
  try {
    mkdirSync(join(source, "logs", "session"), { recursive: true });
    const staged = stageVibeHome({ sourceHome: source, shareSessions: false });
    try {
      assert.equal(existsSync(join(staged.path, "logs", "session")), false);
    } finally {
      staged.dispose();
    }
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
});

test("buildStagedVibeEnv pins isolation flags per mode and preserves caller agent/auth env", () => {
  const probeEnv = buildStagedVibeEnv({
    baseEnv: { MISTRAL_API_KEY: "keep-me" },
    stagedHome: "/tmp/staged-probe",
    mode: "probe",
  });
  assert.equal(probeEnv.VIBE_HOME, "/tmp/staged-probe");
  assert.equal(probeEnv.MISTRAL_API_KEY, "keep-me");
  assert.equal(probeEnv.VIBE_ENABLE_TELEMETRY, "false");
  assert.equal(probeEnv.VIBE_ENABLE_UPDATE_CHECKS, "false");
  assert.equal(probeEnv.VIBE_SESSION_LOGGING__ENABLED, "false");
  assert.equal(probeEnv.VIBE_ENABLE_MCP, "false");
  assert.equal(probeEnv.VIBE_ENABLE_CONNECTORS, "false");

  const bridgeOnlyEnv = buildStagedVibeEnv({
    baseEnv: {
      VIBE_DEFAULT_AGENT: "pi-bridge",
      VIBE_AGENT_PATHS: '["/agents"]',
    },
    stagedHome: "/tmp/staged-provider",
    mode: "provider",
    bridge: true,
    bridgeOnly: true,
  });
  assert.equal(bridgeOnlyEnv.VIBE_HOME, "/tmp/staged-provider");
  assert.equal(bridgeOnlyEnv.VIBE_DEFAULT_AGENT, "pi-bridge");
  assert.equal(bridgeOnlyEnv.VIBE_AGENT_PATHS, '["/agents"]');
  assert.equal(bridgeOnlyEnv.VIBE_INCLUDE_PROJECT_CONTEXT, "false");
  assert.equal(bridgeOnlyEnv.VIBE_ENABLE_SUBAGENTS, "false");
  assert.equal(bridgeOnlyEnv.VIBE_ENABLE_BACKGROUND_PROCESSES, "false");
  assert.equal(bridgeOnlyEnv.VIBE_ENABLE_CONNECTORS, "false");
});

async function untilEqual(file: string, expected: string): Promise<void> {
  const read = (): string | undefined =>
    existsSync(file) ? readFileSync(file, "utf8") : undefined;
  for (let i = 0; i < 100 && read() !== expected; i++) {
    // eslint-disable-next-line no-await-in-loop -- Polling waits between checks.
    await sleep(20);
  }
  assert.equal(read(), expected);
}

test("a refresh in one staged home reaches the source and other staged homes while they run", async () => {
  const source = mkdtempSync(join(tmpdir(), "pi-vibe-token-sync-"));
  const original = join(source, "oidc_tokens.json");
  writeFileSync(original, "r1");
  const first = stageVibeHome({ sourceHome: source, shareSessions: false });
  const second = stageVibeHome({ sourceHome: source, shareSessions: false });
  try {
    writeFileSync(join(first.path, "oidc_tokens.json"), "r2");
    await untilEqual(original, "r2");
    await untilEqual(join(second.path, "oidc_tokens.json"), "r2");

    writeFileSync(join(second.path, "oidc_tokens.json"), "r3");
    await untilEqual(original, "r3");
    await untilEqual(join(first.path, "oidc_tokens.json"), "r3");
  } finally {
    first.dispose();
    second.dispose();
    assert.equal(readFileSync(original, "utf8"), "r3");
    rmSync(source, { recursive: true, force: true });
  }
});

test("a login at the source reaches a staged home that lost or never had its sign-in", async () => {
  const source = mkdtempSync(join(tmpdir(), "pi-vibe-token-login-"));
  const signedOut = stageVibeHome({ sourceHome: source, shareSessions: false });
  try {
    writeFileSync(join(source, "oidc_tokens.json"), "login-1");
    await untilEqual(join(signedOut.path, "oidc_tokens.json"), "login-1");

    rmSync(join(signedOut.path, "oidc_tokens.json"));
    writeFileSync(join(source, "oidc_tokens.json"), "login-2");
    await untilEqual(join(signedOut.path, "oidc_tokens.json"), "login-2");
  } finally {
    signedOut.dispose();
    rmSync(source, { recursive: true, force: true });
  }
});

test("a staged home neither restores a sign-in removed at the source nor removes the source's", () => {
  const source = mkdtempSync(join(tmpdir(), "pi-vibe-token-logout-"));
  const original = join(source, "oidc_tokens.json");
  try {
    writeFileSync(original, "r1");
    const loggedOut = stageVibeHome({
      sourceHome: source,
      shareSessions: false,
    });
    rmSync(original);
    writeFileSync(join(loggedOut.path, "oidc_tokens.json"), "r2");
    loggedOut.dispose();
    assert.equal(existsSync(original), false);

    writeFileSync(original, "r1");
    const rejected = stageVibeHome({
      sourceHome: source,
      shareSessions: false,
    });
    rmSync(join(rejected.path, "oidc_tokens.json"));
    rejected.dispose();
    assert.equal(readFileSync(original, "utf8"), "r1");
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
});

test(
  "staged homes share the source's OIDC refresh lock",
  { skip: process.platform === "win32" },
  () => {
    const source = mkdtempSync(join(tmpdir(), "pi-vibe-refresh-lock-"));
    const name = ".oidc_tokens.json.refresh.lock";
    const staged = stageVibeHome({ sourceHome: source, shareSessions: false });
    try {
      assert.equal(
        realpathSync(join(staged.path, name)),
        realpathSync(join(source, name)),
      );
    } finally {
      staged.dispose();
      assert.equal(existsSync(join(source, name)), true);
      rmSync(source, { recursive: true, force: true });
    }
  },
);
