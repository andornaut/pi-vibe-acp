#!/usr/bin/env node
/**
 * Keep release notes short: roughly 2-3 rows, about 200 words.
 *
 * `node scripts/check-release-notes.mjs [version]` checks that version, or the
 * Unreleased section (falling back to the newest version). `--pre-push` reads
 * git's ref lines from stdin: branch pushes check Unreleased (or the newest
 * version), version tags check the matching release section at the pushed commit.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const MAX_WORDS = 200;
const [arg] = process.argv.slice(2);

if (arg === "--pre-push") {
  for (const line of readFileSync(0, "utf8").split(/\r?\n/)) {
    const [ref, sha] = line.split(" ");
    if (!sha || /^0+$/.test(sha)) continue;
    const tag = /^refs\/tags\/v(\d+\.\d+\.\d+)$/.exec(ref);
    if (ref.startsWith("refs/heads/")) checkAt(sha, undefined);
    else if (tag) checkAt(sha, tag[1]);
  }
} else {
  check(readFileSync("CHANGELOG.md", "utf8"), arg);
}

function checkAt(sha, version) {
  let text;
  try {
    text = execFileSync("git", ["show", `${sha}^{commit}:CHANGELOG.md`], { encoding: "utf8" });
  } catch (error) {
    fail(`could not read CHANGELOG.md at ${sha}: ${error.message}`);
  }
  check(text, version);
}

function check(changelog, wanted) {
  const lines = changelog.split(/\r?\n/);
  const headings = lines.flatMap((line, index) => {
    const label = sectionLabel(line);
    return label ? [{ label, index }] : [];
  });

  let version = wanted;
  if (!version) {
    version = headings.some((heading) => heading.label === "Unreleased")
      ? "Unreleased"
      : headings.find((heading) => /^\d+\.\d+\.\d+$/.test(heading.label))?.label;
  }
  if (!version) fail("CHANGELOG.md has no Unreleased or version heading");

  const position = headings.findIndex((heading) => heading.label === version);
  if (position < 0) fail(`CHANGELOG.md is missing the ${version} release section`);

  const start = headings[position].index + 1;
  const end = position + 1 < headings.length ? headings[position + 1].index : lines.length;
  const section = lines.slice(start, end).join("\n").trim();
  // Count word-like tokens so bullets, punctuation, and code fences do not count.
  const words = section.split(/\s+/).filter((token) => /[A-Za-z0-9]/.test(token)).length;
  if (words > MAX_WORDS) {
    fail(`CHANGELOG.md: ${version} release notes are ${words} words, over the ${MAX_WORDS}-word limit; keep them to roughly 2-3 rows.`);
  }
}

/** `## 0.1.0`, `## [0.1.0] - 2026-01-01`, `## Unreleased`, `## [Unreleased]`. */
function sectionLabel(line) {
  return /^## +\[?([^\]\s]+)\]?(?:\s+-\s+\d{4}-\d{2}-\d{2})?\s*$/.exec(line)?.[1];
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
