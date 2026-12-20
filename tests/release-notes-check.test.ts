import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Pin the pre-push release-note budget: branch pushes check Unreleased (or the
 * newest version when there is no Unreleased heading), version tags check their
 * own section at the tagged commit, and only that section counts toward 200 words.
 */

const SCRIPT = fileURLToPath(new URL("../scripts/check-release-notes.mjs", import.meta.url));

function runScript(args: string[], options: { cwd?: string; input?: string } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: options.cwd,
    input: options.input,
    encoding: "utf8",
  });
}

function tempRepo(): { dir: string; commit: (changelog: string) => string; tag: (name: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-release-notes-"));
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git(["init", "-q"]);
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
  const commit = (changelog: string) => {
    writeFileSync(join(dir, "CHANGELOG.md"), changelog);
    git(["add", "CHANGELOG.md"]);
    git([...identity, "commit", "-q", "-m", "release notes fixture"]);
    return git(["rev-parse", "HEAD"]);
  };
  const tag = (name: string) => {
    git([...identity, "tag", "-a", name, "-m", name]);
    return git(["rev-parse", name]);
  };
  return { dir, commit, tag };
}

function refLine(ref: string, sha: string): string {
  return `${ref} ${sha} ${ref} ${"0".repeat(40)}\n`;
}

function words(count: number): string {
  return Array.from({ length: count }, (_, index) => `word${index + 1}`).join(" ");
}

function withChangelog(changelog: string, callback: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-release-notes-"));
  try {
    writeFileSync(join(dir, "CHANGELOG.md"), changelog);
    callback(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("release notes check: direct mode measures only the requested section in words", () => {
  withChangelog(
    ["# Changelog", "", "## [Unreleased]", "", "- Short entry.", "", "## [9.9.9] - 2026-12-20", "", `- ${words(201)}`].join("\n"),
    (dir) => {
      const pass = runScript([], { cwd: dir });
      assert.equal(pass.status, 0, pass.stderr);

      const fail = runScript(["9.9.9"], { cwd: dir });
      assert.equal(fail.status, 1);
      assert.match(fail.stderr, /9\.9\.9 release notes are 201 words/);
    },
  );
});

test("release notes check: 200 words pass across wrapped bullets, 201 fail", () => {
  const exact = Array.from({ length: 200 }, (_, index) => `word${index + 1}`);
  const wrapped = [exact.slice(0, 70).join(" "), exact.slice(70, 140).join(" "), exact.slice(140).join(" ")];
  withChangelog(["# Changelog", "", "## Unreleased", "", `- ${wrapped.join("\n  ")}`].join("\n"), (dir) => {
    const pass = runScript([], { cwd: dir });
    assert.equal(pass.status, 0, pass.stderr);

    writeFileSync(join(dir, "CHANGELOG.md"), ["# Changelog", "", "## Unreleased", "", `- ${words(201)}`].join("\n"));
    const fail = runScript([], { cwd: dir });
    assert.equal(fail.status, 1);
    assert.match(fail.stderr, /Unreleased release notes are 201 words/);
  });
});

test("release notes check: pre-push allows a branch with concise notes", () => {
  const repo = tempRepo();
  try {
    const sha = repo.commit("# Changelog\n\n## 0.1.0\n\n- A short entry.\n");
    const result = runScript(["--pre-push"], { cwd: repo.dir, input: refLine("refs/heads/main", sha) });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("release notes check: pre-push rejects more than 200 Unreleased words on a branch", () => {
  const repo = tempRepo();
  try {
    const sha = repo.commit(`# Changelog\n\n## Unreleased\n\n- ${words(201)}\n`);
    const result = runScript(["--pre-push"], { cwd: repo.dir, input: refLine("refs/heads/main", sha) });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unreleased release notes are 201 words/);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("release notes check: pre-push checks the tagged version, not Unreleased", () => {
  const repo = tempRepo();
  try {
    const sha = repo.commit(
      `# Changelog\n\n## [Unreleased]\n\n- Short.\n\n## [9.9.9] - 2026-12-20\n\n- ${words(201)}\n`,
    );
    const tagged = repo.tag("v9.9.9");

    const branch = runScript(["--pre-push"], { cwd: repo.dir, input: refLine("refs/heads/main", sha) });
    assert.equal(branch.status, 0, branch.stderr);

    const tag = runScript(["--pre-push"], { cwd: repo.dir, input: refLine("refs/tags/v9.9.9", tagged) });
    assert.equal(tag.status, 1);
    assert.match(tag.stderr, /9\.9\.9 release notes are 201 words/);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("release notes check: pre-push rejects a version tag with no changelog section", () => {
  const repo = tempRepo();
  try {
    repo.commit("# Changelog\n\n## 0.1.0\n\n- Short.\n");
    const tagged = repo.tag("v9.9.9");
    const result = runScript(["--pre-push"], { cwd: repo.dir, input: refLine("refs/tags/v9.9.9", tagged) });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /missing the 9\.9\.9 release section/);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});
