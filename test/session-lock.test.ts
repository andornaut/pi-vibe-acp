import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";

import {
  claimSessionLock,
  releaseSessionLock,
  sessionClaimFiles,
  sessionLockDir,
  sweepStaleSessionLocks,
} from "../extensions/lib/session-lock.js";
import {
  holdClaimOutside,
  leaveStaleClaimOutside,
  raceClaimOutside,
} from "./helpers.js";
import { TEST_VIBE_HOME } from "./vibe-home.js";

/** The module under test, for probes that need a fresh process environment. */
// A file:// URL, not a bare path: child probes import this, and on Windows an
// absolute path like D:\... is rejected by the ESM loader as a scheme.
const LOCK_MODULE = new URL(
  "../extensions/lib/session-lock.ts",
  import.meta.url,
).href;

/**
 * The staleness rules read the boot id, the process start time, and the pid
 * namespace from `/proc`. Where it is absent, liveness rests on the pid alone and
 * those cases cannot be posed, so the tests below skip rather than assert a rule
 * the platform has no data for.
 */
const HAS_PROC =
  existsSync("/proc/self/stat") &&
  existsSync("/proc/sys/kernel/random/boot_id");
const PROC_REASON =
  "needs /proc for the boot id, the process start time, and the pid namespace";
const NO_PROC_REASON = HAS_PROC ? false : PROC_REASON;

/** A real zombie needs a parent that never reaps it, which perl can do and node cannot. */
const HAS_PERL = spawnSync("perl", ["-e", "exit 0"]).status === 0;
const ZOMBIE_REASON = HAS_PROC
  ? "needs perl to leave a child un-reaped; node reaps its own children"
  : PROC_REASON;
const NO_ZOMBIE_REASON = HAS_PERL && HAS_PROC ? false : ZOMBIE_REASON;

/** This machine's boot id, so the recycled-pid case differs only in `start`. */
function readBootIdForTest(): string {
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
}

/**
 * `/etc/machine-id` is what a claim records as its host. Without it there is no
 * way to tell another machine's claim from a stale one here, so those cases skip.
 */
const HAS_MACHINE_ID = existsSync("/etc/machine-id");
const MACHINE_REASON =
  "needs /etc/machine-id to tell another host's claim from a stale one";
const NO_MACHINE_REASON = HAS_MACHINE_ID ? false : MACHINE_REASON;

function machineIdForTest(): string {
  return readFileSync("/etc/machine-id", "utf8").trim();
}

/** A Vibe session id nobody else in the suite can generate. */
const freshId = () => `lock-test-${randomUUID()}`;

function cleanup(id: string): void {
  rmSync(sessionLockDir(id), { recursive: true, force: true });
}

/** Owning pids recorded for one conversation, read from the claim files. */
function owners(id: string): number[] {
  return sessionClaimFiles(id).map(
    (path) => (JSON.parse(readFileSync(path, "utf8")) as { pid: number }).pid,
  );
}

test("a claim held by another live process is refused, not shared", async () => {
  const id = freshId();
  const holder = await holdClaimOutside(id);
  try {
    const claim = claimSessionLock(id);
    assert.equal(claim.ok, false, "two processes claimed one Vibe session");
    assert.equal(claim.ok === false && claim.reason, "held");
    assert.equal(
      claim.ok === false && claim.reason === "held"
        ? claim.owner.pid
        : undefined,
      holder.pid,
    );

    // A refused claim leaves nothing of its own behind, and must not evict the
    // claim it lost to.
    assert.deepEqual(
      owners(id),
      [holder.pid],
      "the refused claim was recorded anyway",
    );

    // Releasing from here must not evict the real owner's claim.
    releaseSessionLock(id);
    assert.deepEqual(owners(id), [holder.pid]);

    await holder.stop();
    // The holder is gone, so its claim is stale and this process may take it.
    const after = claimSessionLock(id);
    assert.equal(
      after.ok,
      true,
      "a stale claim from an exited process blocked the claim",
    );
    assert.deepEqual(
      owners(id),
      [process.pid],
      "the swept claim was not replaced for this process",
    );
    releaseSessionLock(id);
    assert.deepEqual(
      sessionClaimFiles(id),
      [],
      "releasing this process's claim left the file behind",
    );
  } finally {
    await holder.stop();
    cleanup(id);
  }
});

test("a claim left behind by a crashed process is swept", async () => {
  const id = freshId();
  const deadPid = await leaveStaleClaimOutside(id);
  assert.deepEqual(owners(id), [deadPid], "the helper left no claim to sweep");
  const claim = claimSessionLock(id);
  assert.equal(
    claim.ok,
    true,
    `a claim from dead pid ${deadPid} blocked the claim`,
  );
  assert.deepEqual(
    owners(id),
    [process.pid],
    "the dead process's claim was not removed",
  );
  releaseSessionLock(id);
  assert.deepEqual(sessionClaimFiles(id), []);
});

test("claims are per conversation, not per process", () => {
  const first = freshId();
  const second = freshId();
  try {
    assert.notEqual(sessionLockDir(first), sessionLockDir(second));
    assert.equal(claimSessionLock(first).ok, true);
    const other = claimSessionLock(second);
    assert.equal(
      other.ok,
      true,
      "a second conversation was blocked by another conversation's claim",
    );
    assert.deepEqual(owners(first), [process.pid]);
    assert.deepEqual(owners(second), [process.pid]);
    releaseSessionLock(first);
    releaseSessionLock(second);
  } finally {
    cleanup(first);
    cleanup(second);
  }
});

test("claiming twice from one process is one claim", () => {
  // Pi re-adopts a persisted session on every start and branch move, and a worker
  // is claimed both when created and when its conversation becomes resumable.
  const id = freshId();
  try {
    assert.equal(claimSessionLock(id).ok, true);
    assert.equal(
      claimSessionLock(id).ok,
      true,
      "the second claim from one process was refused",
    );
    assert.deepEqual(
      owners(id),
      [process.pid],
      "one process left two claims behind",
    );
  } finally {
    cleanup(id);
  }
});

test("a sweep removes dead owners and keeps live ones", async () => {
  // Claims outlive the processes that made them, so the directory would grow
  // without bound on a machine whose temp dir is never cleaned.
  const mine = freshId();
  const dead = freshId();
  const foreign = freshId();
  assert.equal(claimSessionLock(mine).ok, true);
  const holder = await holdClaimOutside(foreign);
  // After the holder: a helper's own first claim sweeps the directory, which
  // would remove the dead claim before this test could look at it.
  const deadPid = await leaveStaleClaimOutside(dead);
  try {
    const removed = sweepStaleSessionLocks();
    assert.ok(
      removed >= 1,
      `the sweep removed ${removed} of at least one dead claim (pid ${deadPid})`,
    );
    assert.deepEqual(
      sessionClaimFiles(dead),
      [],
      "a dead owner's claim survived the sweep",
    );
    assert.deepEqual(
      owners(foreign),
      [holder.pid],
      "the sweep removed a live foreign claim",
    );
    assert.deepEqual(
      owners(mine),
      [process.pid],
      "the sweep removed this process's own claim",
    );
  } finally {
    await holder.stop();
    releaseSessionLock(mine);
    cleanup(dead);
    cleanup(foreign);
  }
});

test("processes racing for one conversation never both win", async () => {
  // The lock exists to keep two writers out, so it must hold up when processes
  // start together rather than one after another: taking over the same stale
  // claim must not hand it to two of them. One winner or none, never two.
  const id = freshId();
  try {
    let roundsWithWinner = 0;
    for (let round = 0; round < 3; round += 1) {
      // Start from a stale claim so the racers take it over instead of creating it.
      // eslint-disable-next-line no-await-in-loop -- The steps race on one lock and must run in order.
      const stalePid = await leaveStaleClaimOutside(id);
      assert.deepEqual(
        owners(id),
        [stalePid],
        "the round did not start from a stale claim",
      );
      // eslint-disable-next-line no-await-in-loop -- The steps race on one lock and must run in order.
      const racers = await Promise.all(
        Array.from({ length: 5 }, () => raceClaimOutside(id)),
      );
      try {
        const winners = racers.filter((racer) => racer.claim.ok);
        assert.ok(
          winners.length <= 1,
          `${winners.length} processes claimed one conversation at once`,
        );
        if (winners.length === 1) {
          roundsWithWinner += 1;
        }
        // Whoever lost withdraws its own claim, so the winners are the only owners.
        assert.deepEqual(
          owners(id).sort(),
          winners.map((winner) => winner.pid).sort(),
          "a refused claim stayed on disk",
        );
        for (const loser of racers.filter((racer) => !racer.claim.ok)) {
          assert.equal(
            loser.claim.reason === "held" ||
              loser.claim.reason === "unavailable",
            true,
          );
        }
      } finally {
        for (const racer of racers) {
          // eslint-disable-next-line no-await-in-loop -- The steps race on one lock and must run in order.
          await racer.stop();
        }
        cleanup(id);
      }
    }
    assert.ok(
      roundsWithWinner > 0,
      "no round produced a winner, so nothing was exercised",
    );
  } finally {
    cleanup(id);
  }
});

test("a sweep removes temp files left by a process that died mid-publish", async () => {
  // Publishing writes a temp file and links it into place; a process killed
  // between the two leaves a temp file no claim will ever replace.
  const id = freshId();
  const dir = sessionLockDir(id);
  const deadPid = await leaveStaleClaimOutside(id);
  try {
    mkdirSync(dir, { recursive: true });
    const deadTemp = join(dir, `stale.claim.${deadPid}.1.tmp`);
    const liveTemp = join(dir, `inflight.claim.${process.pid}.1.tmp`);
    writeFileSync(deadTemp, "");
    writeFileSync(liveTemp, "{}");
    sweepStaleSessionLocks();
    assert.equal(
      sessionClaimFiles(id).length,
      0,
      "the sweep left the dead claim behind",
    );
    assert.equal(
      existsSync(deadTemp),
      false,
      "a dead writer's temp file survived the sweep",
    );
    assert.equal(
      existsSync(liveTemp),
      true,
      "the sweep removed a live writer's temp file",
    );
  } finally {
    cleanup(id);
  }
});

test("a release never removes a claim that names another process", () => {
  // The guard the first test cannot reach: a refused claimant has no file of its
  // own, so "no file of mine" would satisfy it. Here the name this process would
  // use holds somebody else's record.
  const id = freshId();
  try {
    assert.equal(claimSessionLock(id).ok, true);
    const [mine] = sessionClaimFiles(id);
    assert.ok(mine, "the claim left no file to rewrite");
    writeFileSync(
      mine,
      JSON.stringify({ pid: process.pid + 1, start: "0", boot: "elsewhere" }),
    );
    releaseSessionLock(id);
    assert.ok(
      existsSync(mine),
      "a release removed a claim whose record is another process",
    );
    writeFileSync(mine, "not json");
    releaseSessionLock(id);
    assert.ok(existsSync(mine), "a release removed a claim it could not read");
  } finally {
    cleanup(id);
  }
});

test("an unreadable claim is kept and refuses a takeover", () => {
  const id = freshId();
  const dir = sessionLockDir(id);
  const foreign = join(dir, "foreign.claim");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(foreign, "not json");
    sweepStaleSessionLocks();
    assert.ok(
      existsSync(foreign),
      "the sweep removed a claim it could not judge",
    );

    const claim = claimSessionLock(id);
    assert.deepEqual(claim, { ok: false, reason: "unavailable" });
    assert.ok(
      existsSync(foreign),
      "the claimant removed a claim it could not judge",
    );
    assert.deepEqual(
      sessionClaimFiles(id),
      [foreign],
      "the refused claimant left its own claim behind",
    );
  } finally {
    cleanup(id);
  }
});

test("a sweep leaves a directory it did not empty", () => {
  // The directory is the one another process creates between its mkdir and its
  // publish; removing it turns a claim into a silent failure.
  const id = freshId();
  const dir = sessionLockDir(id);
  try {
    mkdirSync(dir, { recursive: true });
    sweepStaleSessionLocks();
    assert.ok(
      existsSync(dir),
      "the sweep removed a directory it emptied nothing in",
    );
    assert.deepEqual(sessionClaimFiles(id), []);
  } finally {
    cleanup(id);
  }
});

/** Write a claim file for this conversation naming an arbitrary owner. */
function plantClaim(id: string, owner: Record<string, unknown>): string {
  const dir = sessionLockDir(id);
  mkdirSync(dir, { recursive: true });
  const path = join(
    dir,
    `${owner.pid}-${owner.start ?? "na"}-${owner.boot ?? "na"}.claim`,
  );
  writeFileSync(path, JSON.stringify(owner));
  return path;
}

/** Ask a fresh process where it would claim, under the environment given. */
function probeLockDir(env: Record<string, string>): string {
  const source = [
    `import { sessionLockDir } from ${JSON.stringify(LOCK_MODULE)};`,
    `process.stdout.write(sessionLockDir("path-probe") + "\\n");`,
  ].join("\n");
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", source],
    {
      env: { ...process.env, ...env },
      encoding: "utf8",
    },
  );
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim();
}

test(
  "a claim from another machine is kept, not taken over",
  { skip: NO_MACHINE_REASON },
  async () => {
    // A home shared over the network can hold a claim from a host whose process
    // table this one cannot inspect. Taking it over would grant a second writer,
    // so the claim stands even though its pid is gone here.
    const id = freshId();
    const deadPid = await leaveStaleClaimOutside(id);
    try {
      const path = plantClaim(id, {
        pid: deadPid,
        start: "1",
        boot: "another-boot",
        machine: "another-machine",
      });
      const claim = claimSessionLock(id);
      assert.equal(
        claim.ok,
        false,
        "a claim written on another machine was taken over",
      );
      assert.equal(claim.ok === false && claim.reason, "held");
      assert.equal(
        claim.ok === false && claim.reason === "held"
          ? claim.owner.remote
          : undefined,
        true,
      );
      assert.equal(
        existsSync(path),
        true,
        "another machine's claim was removed",
      );
    } finally {
      cleanup(id);
    }
  },
);

test(
  "a claim names its machine, so another host can recognise it",
  { skip: NO_MACHINE_REASON },
  () => {
    const id = freshId();
    try {
      assert.equal(claimSessionLock(id).ok, true);
      const file = sessionClaimFiles(id)[0];
      assert.ok(file, "the claim was not written");
      const record = JSON.parse(readFileSync(file, "utf8")) as {
        machine?: string;
      };
      assert.equal(record.machine, machineIdForTest());
      releaseSessionLock(id);
    } finally {
      cleanup(id);
    }
  },
);

test(
  "a claim from another pid namespace is kept, not swept",
  { skip: NO_PROC_REASON },
  () => {
    // The pid names a process this one cannot inspect. Treating it as gone is the
    // double-writer outcome, so an unknowable owner keeps its claim.
    const id = freshId();
    try {
      // Same boot and a live pid, so only the namespace decides: if that check
      // were missing this claim would be judged from this namespace's process
      // table and taken over.
      const path = plantClaim(id, {
        pid: process.pid + 1,
        start: "-1",
        boot: readBootIdForTest(),
        ns: "pid:[4026539999]",
      });
      const claim = claimSessionLock(id);
      assert.equal(
        claim.ok,
        false,
        "a claim from another pid namespace was taken over",
      );
      assert.ok(
        existsSync(path),
        "the sweep removed a claim it could not judge",
      );
    } finally {
      cleanup(id);
    }
  },
);

test(
  "a claim from a previous boot is stale whatever its pid is doing now",
  { skip: NO_PROC_REASON },
  () => {
    const id = freshId();
    try {
      // Our own pid, a boot that is not this one: the process that wrote it is gone.
      plantClaim(id, { pid: process.pid, start: "0", boot: "another-boot" });
      assert.equal(
        claimSessionLock(id).ok,
        true,
        "a claim from a previous boot blocked the claim",
      );
      assert.deepEqual(
        owners(id),
        [process.pid],
        "the stale claim was not replaced",
      );
    } finally {
      cleanup(id);
    }
  },
);

test(
  "a claim whose pid was recycled belongs to nobody",
  { skip: NO_PROC_REASON },
  () => {
    const id = freshId();
    try {
      // A live pid with a start time that is not the current one: the original
      // process exited and this unrelated one inherited the number.
      plantClaim(id, {
        pid: process.ppid,
        start: "-1",
        boot: readBootIdForTest(),
      });
      assert.equal(
        claimSessionLock(id).ok,
        true,
        "a recycled pid kept a dead claim alive",
      );
    } finally {
      cleanup(id);
    }
  },
);

test("a sweep removes a directory that held only a dead writer's temp file", async () => {
  // The directory itself is the leftover this sweep exists to clear.
  const id = freshId();
  const dir = sessionLockDir(id);
  const deadPid = await leaveStaleClaimOutside(id);
  try {
    mkdirSync(dir, { recursive: true });
    const temp = join(dir, `stale.claim.${deadPid}.1.tmp`);
    writeFileSync(temp, "");
    sweepStaleSessionLocks();
    assert.equal(
      existsSync(temp),
      false,
      "a dead writer's temp file survived the sweep",
    );
    assert.equal(
      existsSync(dir),
      false,
      "an emptied directory was left behind",
    );
  } finally {
    cleanup(id);
  }
});

test("an empty VIBE_HOME counts as unset, as it does for Vibe", () => {
  // Vibe's resolver takes an empty value as unset, so this must too: a relative
  // root would put claims in the working directory and never meet the agent's.
  const dir = probeLockDir({ VIBE_HOME: "" });
  assert.equal(isAbsolute(dir), true, `the claim root was relative: ${dir}`);
  assert.ok(
    dir.startsWith(join(homedir(), ".vibe")),
    `an empty VIBE_HOME did not fall back to the home's .vibe: ${dir}`,
  );
});

test("a configured VIBE_HOME naming the default home is the same namespace", () => {
  // Vibe expands `~` in an override; if this did not, an explicit `~/.vibe`
  // would claim somewhere else than the default it names, and the two would
  // never meet.
  const unset = probeLockDir({ VIBE_HOME: "" });
  assert.equal(probeLockDir({ VIBE_HOME: join(homedir(), ".vibe") }), unset);
  assert.equal(
    probeLockDir({ VIBE_HOME: "~/.vibe" }),
    unset,
    "a ~/.vibe override expanded elsewhere",
  );
});

test("claims follow the Vibe home, not the home directory", () => {
  // Two processes with different `$HOME` but one `$VIBE_HOME` load the same
  // sessions, so they must meet in the same claim namespace. Keying on the home
  // directory would split them, and both would resume the same conversation.
  const shared = join(TEST_VIBE_HOME, "..", `shared-${randomUUID()}`);
  const here = probeLockDir({ HOME: "/nonexistent-home", VIBE_HOME: shared });
  const other = probeLockDir({ HOME: "/another-home", VIBE_HOME: shared });
  assert.equal(
    here,
    other,
    "one Vibe home claimed through two different claim roots",
  );
  assert.ok(
    here.startsWith(join(shared, ".pi-vibe-acp", "locks")),
    `unexpected root: ${here}`,
  );

  // Different Vibe homes hold different conversations, so they must not block
  // each other.
  const elsewhere = probeLockDir({ VIBE_HOME: join(shared, "other") });
  assert.notEqual(here, elsewhere, "two Vibe homes shared one claim namespace");
});

/** A child whose only job is to exit and stay un-reaped, so its pid is a zombie. */
async function startZombie(): Promise<{ pid: number; stop: () => void }> {
  const helper = spawn(
    "perl",
    [
      "-e",
      '$|=1; my $pid = fork(); exit 0 if !$pid; print "$pid\\n"; sleep 120',
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const pid = await new Promise<number>((resolve, reject) => {
    let buffered = "";
    helper.stdout.setEncoding("utf8");
    helper.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      const line = buffered.split("\n")[0];
      if (line) {
        resolve(Number(line));
      }
    });
    helper.once("error", reject);
    helper.once("exit", (code) =>
      reject(new Error(`the zombie's parent exited early (${code})`)),
    );
  });
  return { pid, stop: () => helper.kill() };
}

/** `/proc/<pid>/stat` state letter, once the child has actually exited. */
async function waitForZombie(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const state = readFileSync(`/proc/${pid}/stat`, "utf8")
      .split(") ")[1]
      ?.split(" ")[0];
    if (state === "Z") {
      return;
    }
    // eslint-disable-next-line no-await-in-loop -- Polling waits between checks.
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error(`pid ${pid} never became a zombie`);
}

test(
  "a claim held by a zombie is stale, not live",
  { skip: NO_ZOMBIE_REASON },
  async () => {
    // An un-reaped child still answers `kill(pid, 0)`, so a Pi that crashed and was
    // never waited for would hold its conversation forever on the pid check alone.
    const id = freshId();
    const zombie = await startZombie();
    try {
      await waitForZombie(zombie.pid);
      const path = plantClaim(id, {
        pid: zombie.pid,
        boot: readBootIdForTest(),
      });
      const claim = claimSessionLock(id);
      assert.equal(
        claim.ok,
        true,
        "a claim from an un-reaped pid blocked the claim",
      );
      assert.equal(
        existsSync(path),
        false,
        "the zombie's claim was not removed",
      );
    } finally {
      zombie.stop();
      cleanup(id);
    }
  },
);
