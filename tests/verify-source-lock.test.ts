import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { CliError } from "@antelopejs/core/cli";
import { lockVerification } from "../src/run-lock";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { isTextList } from "./helpers/guards";

const LOCK = join(__dirname, "..", "src", "run-lock.ts");

void it("refuses a second verification of a layer while the first runs, naming its pid", () => {
  const layer = temporaryDirectory("run-lock-");
  const release = lockVerification(layer);
  try {
    assert.throws(
      () => lockVerification(layer),
      (error) =>
        error instanceof CliError &&
        error.message.includes("is already running") &&
        error.problem.reason?.includes(`Process ${process.pid} `) === true,
    );
  } finally {
    release();
  }
  lockVerification(layer)();
});

/** Runs `script` in a process that dies before it releases any lock it took. */
function dieAfter(script: string): void {
  const killed = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      `${script}\nprocess.kill(process.pid, "SIGKILL");`,
    ],
    { timeout: 10_000, killSignal: "SIGKILL" },
  );
  assert.notEqual(
    killed.status,
    0,
    "the run died before it released its locks",
  );
}

/** Leaves the lock of each target behind, held by a pid that is gone. */
function dieHoldingLocks(targets: string[]): void {
  dieAfter(`
    const { lockVerification } = require(${JSON.stringify(LOCK)});
    for (const target of ${JSON.stringify(targets)}) lockVerification(target);
  `);
}

/** Leaves, beside the dead lock of each target, the takeover file of a run that died while it removed the lock. */
function dieTakingOver(targets: string[]): void {
  dieAfter(`
    const fs = require("node:fs");
    const rmSync = fs.rmSync;
    fs.rmSync = (path, options) =>
      String(path).endsWith(".new") ? rmSync(path, options) : undefined;
    const { lockVerification } = require(${JSON.stringify(LOCK)});
    for (const target of ${JSON.stringify(targets)}) {
      try {
        lockVerification(target);
      } catch {}
    }
  `);
}

const RACERS = 8;
const TRIALS = 120;
const RACE_DELAY_MS = 3000;
const TRIAL_MS = 20;
/** How long before a trial a racer wakes up to wait for its instant in a loop, which a sleep alone would miss. */
const WAKE_MS = 2;

function parseOutcomes(output: string): string[] {
  const outcomes: unknown = JSON.parse(output);
  assert.ok(isTextList(outcomes), `a list of outcomes: ${output}`);
  return outcomes;
}

/**
 * `RACERS` processes lock each target in turn, all of them at the same
 * instant, and sleep in between. Each keeps what it took until every one of
 * them has reported, so a process that lags behind the others never takes a
 * lock another one let go of. Resolves with what each process got, per target.
 */
async function race(targets: string[]): Promise<string[][]> {
  const startAt = Date.now() + RACE_DELAY_MS;
  const script = `
    const { lockVerification } = require(${JSON.stringify(LOCK)});
    const outcomes = [];
    const releases = [];
    const never = new Int32Array(new SharedArrayBuffer(4));
    setTimeout(() => {
      ${JSON.stringify(targets)}.forEach((target, trial) => {
        const at = ${startAt} + trial * ${TRIAL_MS};
        Atomics.wait(never, 0, 0, Math.max(0, at - ${WAKE_MS} - Date.now()));
        while (Date.now() < at);
        try {
          releases.push(lockVerification(target));
          outcomes.push("held");
        } catch (error) {
          outcomes.push(error.message.includes("is already running") ? "refused" : error.message);
        }
      });
      process.stdout.write(JSON.stringify(outcomes) + "\\n");
      process.stdin.on("end", () => {
        for (const release of releases) release();
      });
      process.stdin.resume();
    }, ${startAt} - Date.now() - 20);
  `;
  const racers = Array.from({ length: RACERS }, () =>
    spawn(process.execPath, ["--import", "tsx", "-e", script], {
      stdio: ["pipe", "pipe", "inherit"],
      timeout: RACE_DELAY_MS + 60_000,
      killSignal: "SIGKILL",
    }),
  );
  const reports = await Promise.all(
    racers.map(
      (racer) =>
        new Promise<string>((resolve) => {
          let output = "";
          racer.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            output += chunk;
            if (output.endsWith("\n")) resolve(output);
          });
          racer.once("close", () => resolve(output));
        }),
    ),
  );
  await Promise.all(
    racers.map(async (racer) => {
      const closed = once(racer, "close");
      racer.stdin.end();
      await closed;
    }),
  );
  const outcomes = reports.map(parseOutcomes);
  return targets.map((_, trial) =>
    outcomes.map((got) => got[trial] ?? "missing").sort(),
  );
}

function trialTargets(): string[] {
  const root = temporaryDirectory("run-lock-");
  return Array.from({ length: TRIALS }, (_, trial) => join(root, `${trial}`));
}

const ONE_HOLDER = [
  "held",
  ...Array.from({ length: RACERS - 1 }, () => "refused"),
];

void it("takes over the lock of a verification that died holding it", () => {
  const layer = temporaryDirectory("run-lock-");
  dieHoldingLocks([layer]);
  assert.doesNotThrow(() => lockVerification(layer)());
});

void it("takes over the lock after two runs died while taking it over, one after the other", () => {
  const layer = temporaryDirectory("run-lock-");
  dieHoldingLocks([layer]);
  dieTakingOver([layer]);
  dieTakingOver([layer]);
  assert.doesNotThrow(() => lockVerification(layer)());
});

void it("gives the lock of a dead verification to one of the runs that race for it", async () => {
  const targets = trialTargets();
  dieHoldingLocks(targets);
  assert.deepEqual(
    await race(targets),
    targets.map(() => ONE_HOLDER),
  );
});

void it("gives the lock to one racing run after a run died while taking it over", async () => {
  const targets = trialTargets();
  dieHoldingLocks(targets);
  dieTakingOver(targets);
  assert.deepEqual(
    await race(targets),
    targets.map(() => ONE_HOLDER),
  );
});

void it("lets verifications of different layers run side by side", () => {
  const release = lockVerification(temporaryDirectory("run-lock-"));
  try {
    assert.doesNotThrow(() =>
      lockVerification(temporaryDirectory("run-lock-"))(),
    );
  } finally {
    release();
  }
});

/** Locks a layer in a process whose temporary directory is `temporary`. */
function lockIn(temporary: string) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      `require(${JSON.stringify(LOCK)}).lockVerification("/layer")();`,
    ],
    { encoding: "utf8", env: { ...process.env, TMPDIR: temporary } },
  );
}

void it(
  "keeps its locks in a directory only its user can write, never behind a link",
  {
    skip: process.platform === "win32",
  },
  () => {
    const name = `ajs-dms-verify-source-${process.getuid?.()}`;
    const shared = temporaryDirectory("run-lock-");
    mkdirSync(join(shared, name));
    chmodSync(join(shared, name), 0o777);
    assert.equal(lockIn(shared).status, 0);
    assert.equal(statSync(join(shared, name)).mode & 0o777, 0o700);

    const linked = temporaryDirectory("run-lock-");
    symlinkSync(join(shared, name), join(linked, name));
    const refused = lockIn(linked);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /is not a directory of the current user/);
  },
);
