import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import { temporaryDirectory } from "./fixtures/temporary-directory.mts";
import { OWN_PACKAGE } from "./helpers/own-package";
import {
  cliCommand,
  runCli,
  BACKEND_URL,
  ESC,
  SESSION_SECRET,
  COMMANDS,
  HELP_WIDTH,
} from "./fixtures/cli-sandbox.mts";

void describe("running outside a DMS project", () => {
  void it("cleans an empty home without a project", async () => {
    const result = await runCli(["clean", "--all"]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /No workspaces found/);
  });

  void it("accepts the update-check opt-out anywhere on the command line", async () => {
    const result = await runCli(["clean", "--all", "--no-update-check"]);
    assert.equal(result.code, 0);
    assert.match(result.stderr, /No workspaces found/);
  });

  void it("names what is missing for a project-bound command", async () => {
    const build = await runCli(["build"]);
    assert.equal(build.code, 1);
    assert.equal(build.stdout, "");
    assert.match(
      build.stderr,
      /✖ Could not evaluate the project's configuration in \S+\n/,
    );
    assert.match(
      build.stderr,
      /→ Run from the project root, or pass --project <dir>\n/,
    );
  });

  void it("requires a session secret to start, and none to build", async () => {
    const noSecret = { env: { DMS_SESSION_SECRET: undefined } };
    const build = await runCli(["build"], noSecret);
    assert.notEqual(build.code, 2);
    assert.doesNotMatch(build.stderr, /DMS_SESSION_SECRET/);

    const start = await runCli(["start", "-b", BACKEND_URL], noSecret);
    assert.equal(start.code, 2);
    assert.equal(start.stdout, "");
    assert.match(start.stderr, /^✖ DMS_SESSION_SECRET is not set\n/);
    assert.match(start.stderr, /→ Create one: openssl rand -hex 32/);
    assert.doesNotMatch(start.stderr, /Error:|at least 32/);

    const short = await runCli(["start", "-b", BACKEND_URL], {
      env: { DMS_SESSION_SECRET: "short" },
    });
    assert.equal(short.code, 2);
    assert.match(
      short.stderr,
      /✖ DMS_SESSION_SECRET is too short: 5 characters, at least 32 needed/,
    );
    assert.match(short.stderr, /openssl rand -hex 32/);

    const dev = await runCli(["dev", "-b", BACKEND_URL], {
      env: { DMS_SESSION_SECRET: "short" },
    });
    assert.equal(dev.code, 2);
    assert.match(dev.stderr, /✖ DMS_SESSION_SECRET is too short/);
    assert.doesNotMatch(dev.stderr, /ajs dms dev|workspace/i);
  });
});

function registerHelpAndUsageTests(): void {
  void it("prints the help on stdout and exits 0 when given no command", async () => {
    for (const args of [["--no-color"], ["--no-update-check"]]) {
      const result = await runCli(args);
      assert.equal(result.code, 0, args.join(" "));
      assert.match(
        result.stdout,
        new RegExp(
          `^ajs dms ${OWN_PACKAGE.version} · DMS frontend for AntelopeJS \\(Vue 3, Vite, Inertia\\)\n\nUsage: ajs dms \\[options\\] \\[command\\]\n`,
        ),
      );
      assert.equal(result.stderr, "");
    }
  });

  void it("reports usage errors with the core template and exit code 2", async () => {
    const command = await runCli(["biuld"]);
    assert.equal(command.code, 2);
    assert.match(command.stderr, /^✖ Unknown command 'biuld'\n/);
    assert.match(command.stderr, /→ Did you mean build\?/);

    const nothing = await runCli(["verify-source"]);
    assert.equal(nothing.code, 2);
    assert.match(nothing.stderr, /^✖ No frontend module to verify\n/);
  });

  void it("reports every problem with verify-source's options at once", async () => {
    const result = await runCli([
      "verify-source",
      "-l",
      "./nope",
      "--local-package",
      "foo",
    ]);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      "✖ Layer path not found: ./nope\n" +
        "  → Pass the root of a DMS frontend package (it contains dms.frontend.ts)\n" +
        "✖ Invalid local package 'foo'\n" +
        "  → Pass it as name=path: --local-package @scope/package=../package\n",
    );

    const missing = await runCli(["verify-source", "--local-package", "foo"]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /^✖ Invalid local package 'foo'\n/);
  });

  void it("exits quietly when the reader of its output goes away", async () => {
    const cli = spawn(process.execPath, [...cliCommand, "help", "dev"], {
      cwd: temporaryDirectory("dms-cli-"),
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NO_UPDATE_NOTIFIER: "1" },
    });
    cli.stdout.destroy();
    let stderr = "";
    cli.stderr.on("data", (chunk) => (stderr += chunk));
    const code = await new Promise((settle) => cli.on("close", settle));
    assert.equal(code, 0);
    assert.equal(stderr, "");
  });
}

void describe("following the ajs output contract", () => {
  registerHelpAndUsageTests();

  void it("accepts the global options of ajs after a command", async () => {
    for (const flag of ["--no-color", "--verbose"]) {
      const result = await runCli(["clean", "--all", flag]);
      assert.equal(result.code, 0, flag);
      assert.match(result.stderr, /No workspaces found/, flag);
    }
  });

  void it("colors feedback only when allowed, and --no-color and NO_COLOR win", async () => {
    const forced = await runCli(["clean"], { env: { FORCE_COLOR: "1" } });
    assert.ok(
      forced.stderr.startsWith(`${ESC}[31m✖${ESC}[39m Nothing to clean`),
      forced.stderr,
    );

    const runs = [
      await runCli(["clean"]),
      await runCli(["clean", "--no-color"], { env: { FORCE_COLOR: "1" } }),
      await runCli(["clean"], { env: { FORCE_COLOR: "1", NO_COLOR: "1" } }),
    ];
    for (const result of runs) {
      assert.equal(result.code, 2);
      assert.ok(!result.stderr.includes(ESC), result.stderr);
    }
  });

  void it("falls back to ASCII symbols on a dumb terminal", async () => {
    const result = await runCli(["clean"], { env: { TERM: "dumb" } });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /^x Nothing to clean/);
    assert.match(result.stderr, /\n {2}> Remove every workspace/);
    assert.doesNotMatch(result.stderr, /[✖→▲✔ℹ]/);

    const build = await runCli(["build"], {
      env: { TERM: "dumb", DMS_SESSION_SECRET: SESSION_SECRET },
    });
    assert.equal(build.code, 1);
    assert.match(build.stderr, /^ajs dms build {2}\. - production\n/);
    assert.doesNotMatch(build.stderr, /[^\n -~]/);
  });

  void it("shows the cause's stack trace only in a verbose run", async () => {
    const quiet = await runCli(["build"], {
      env: { DMS_SESSION_SECRET: SESSION_SECRET },
    });
    assert.equal(quiet.code, 1);
    assert.doesNotMatch(quiet.stderr, /^\s+at /m);
    assert.match(quiet.stderr, /Run with --verbose for the full trace/);

    for (const verbose of [
      { args: ["build", "--verbose"], env: {} },
      { args: ["build", "--verbose=cli"], env: {} },
      { args: ["--verbose=cli,fetch", "build"], env: {} },
      { args: ["--verbose", "build"], env: {} },
      { args: ["build"], env: { ANTELOPEJS_VERBOSE: "*" } },
      { args: ["build"], env: { ANTELOPEJS_VERBOSE: "cli" } },
    ]) {
      const result = await runCli(verbose.args, {
        env: { DMS_SESSION_SECRET: SESSION_SECRET, ...verbose.env },
      });
      assert.equal(result.code, 1, verbose.args.join(" "));
      assert.match(result.stderr, /^\s+at /m, verbose.args.join(" "));
    }
  });
});

void describe("documenting the commands", () => {
  void it("gives every command examples, within 80 columns", async () => {
    for (const command of ["", ...COMMANDS]) {
      const result = await runCli(command ? [command, "--help"] : ["--help"]);
      assert.equal(result.code, 0, command);
      if (command) {
        assert.match(
          result.stdout,
          new RegExp(`\nExamples:\n {2}# .+\n {2}\\$ ajs dms ${command}\\b`),
          command,
        );
      }
      assert.match(result.stdout, / {2}-h, --help +Show help for a command\n/);
      for (const line of result.stdout.split("\n")) {
        assert.ok(line.length <= HELP_WIDTH, `${command}: ${line}`);
      }
      assert.doesNotMatch(result.stdout, /\(default: (\[\]|false)\)/, command);
      assert.doesNotMatch(result.stdout, /env: (\w+)[\s\S]*env: \1\b/, command);
    }
  });

  void it("prints the environment topic on stdout", async () => {
    for (const args of [
      ["help", "environment"],
      ["--no-color", "help", "environment"],
    ]) {
      const result = await runCli(args);
      assert.equal(result.code, 0, args.join(" "));
      assert.equal(result.stderr, "");
      assert.match(result.stdout, /^Environment \(read from the shell/);
      for (const line of result.stdout.split("\n")) {
        assert.ok(line.length <= HELP_WIDTH, line);
      }
    }
  });
});
