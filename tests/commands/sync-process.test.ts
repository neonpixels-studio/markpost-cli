import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FakeMarkpostServer,
  startFakeMarkpostServer,
} from "../helpers/fake-markpost-server.js";

// These tests run the compiled CLI as real child processes against a fake
// markpost server. Locks and signals only mean something across processes, and
// a mocked process.exit would prove nothing about whether a record written
// before Ctrl-C ever got settled.

const REPOSITORY_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILD_TIMEOUT_MS = 180_000;
const WAIT_TIMEOUT_MS = 30_000;
const IS_WINDOWS = process.platform === "win32";
const RECORD = { uuid: "record-1", title: "Hello", content: "Body" };
const PASS_SETTLED = /Deleted 1 records!/;

type RunningCli = {
  child: ChildProcess;
  output: () => string;
  stdout: () => string;
  waitForOutput: (pattern: RegExp) => Promise<void>;
  waitForExit: () => Promise<number | null>;
};

let buildDirectory: string;

const buildCli = (): void => {
  buildDirectory = mkdtempSync(join(tmpdir(), "markpost-cli-build-"));
  // Mirror the installed layout (dist/ beside package.json and node_modules)
  // so `#src/*` resolves through package.json `imports` exactly as it does for
  // a user.
  execFileSync(
    process.execPath,
    [
      join(REPOSITORY_ROOT, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      join(REPOSITORY_ROOT, "tsconfig.json"),
      "--outDir",
      join(buildDirectory, "dist"),
    ],
    { cwd: REPOSITORY_ROOT, stdio: "pipe" },
  );
  copyFileSync(
    join(REPOSITORY_ROOT, "package.json"),
    join(buildDirectory, "package.json"),
  );
  symlinkSync(
    join(REPOSITORY_ROOT, "node_modules"),
    join(buildDirectory, "node_modules"),
    "junction",
  );
};

describe("markpost sync as a real process", () => {
  let home: string;
  let vault: string;
  let server: FakeMarkpostServer;
  const started: ChildProcess[] = [];
  const pendingReleases: (() => void)[] = [];

  // Every path the CLI could use for config is pointed at a throwaway home, so
  // a test can never read or write the developer's real markpost config.
  const environmentFor = (baseUrl: string): NodeJS.ProcessEnv => ({
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    BASE_URL: baseUrl,
    API_TOKEN: "test-token",
    OUTPUT_DIRECTORY: vault,
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  });

  const run = (args: string[], baseUrl = server.baseUrl): RunningCli => {
    const child = spawn(
      process.execPath,
      [join(buildDirectory, "dist", "index.js"), ...args],
      { env: environmentFor(baseUrl), stdio: ["ignore", "pipe", "pipe"] },
    );
    started.push(child);
    let collected = "";
    let collectedStdout = "";
    const listeners = new Set<() => void>();
    const collect = (chunk: Buffer): void => {
      collected += chunk.toString("utf8");
      listeners.forEach((listener) => listener());
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      collectedStdout += chunk.toString("utf8");
    });
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    const exited = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
    });

    const withTimeout = <T>(promise: Promise<T>, what: string): Promise<T> => {
      let timer: NodeJS.Timeout;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`Timed out waiting for ${what}. Output:\n${collected}`),
            ),
          WAIT_TIMEOUT_MS,
        );
      });

      return Promise.race([promise, timeout]).finally(() =>
        clearTimeout(timer),
      );
    };

    return {
      child,
      output: () => collected,
      stdout: () => collectedStdout,
      waitForExit: () => withTimeout(exited, "the process to exit"),
      waitForOutput: (pattern) =>
        withTimeout(
          new Promise<void>((resolve) => {
            const check = (): void => {
              if (pattern.test(collected)) {
                listeners.delete(check);
                resolve();
              }
            };
            listeners.add(check);
            check();
          }),
          `output matching ${pattern}`,
        ),
    };
  };

  const configDirectory = (): string => {
    const configFile = execFileSync(
      process.execPath,
      [join(buildDirectory, "dist", "index.js"), "config", "path"],
      { env: environmentFor(server.baseUrl), encoding: "utf8" },
    ).trim();

    return dirname(configFile);
  };

  const lockPath = (): string => join(configDirectory(), "sync.lock");

  const vaultFiles = (): string[] =>
    existsSync(vault) ? readdirSync(vault).sort() : [];

  const holdNext = (request: string) => {
    const hold = server.holdNext(request);
    pendingReleases.push(hold.release);

    return hold;
  };

  const stopForcefully = async (cli: RunningCli): Promise<void> => {
    cli.child.kill(IS_WINDOWS ? undefined : "SIGKILL");
    await cli.waitForExit();
  };

  beforeAll(buildCli, BUILD_TIMEOUT_MS);

  afterAll(() => {
    rmSync(buildDirectory, { recursive: true, force: true, maxRetries: 5 });
  });

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "markpost-sync-home-"));
    vault = join(home, "vault");
    mkdirSync(home, { recursive: true });
  });

  afterEach(async () => {
    pendingReleases.splice(0).forEach((release) => release());
    started
      .splice(0)
      .forEach((child) => child.kill(IS_WINDOWS ? undefined : "SIGKILL"));
    await server?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  describe("a held lock", () => {
    it("makes a second sync exit non-zero without fetching, writing, or deleting anything", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: true });
      const first = run(["sync"]);
      await first.waitForOutput(PASS_SETTLED);
      const requestsBefore = [...server.requests];
      const filesBefore = vaultFiles();

      const second = run(["sync", "--once"]);
      const exitCode = await second.waitForExit();

      expect(exitCode).toBe(1);
      expect(second.output()).toMatch(/Another sync is running/);
      expect(server.requests).toEqual(requestsBefore);
      expect(vaultFiles()).toEqual(filesBefore);

      await stopForcefully(first);
    }, 60_000);

    it("does not block or get blocked by --dry-run", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: true });
      const first = run(["sync"]);
      await first.waitForOutput(PASS_SETTLED);

      const dryRun = run(["sync", "--dry-run", "--once"]);
      const exitCode = await dryRun.waitForExit();

      expect(exitCode).toBe(0);
      expect(dryRun.output()).not.toMatch(/Another sync is running/);
      expect(existsSync(lockPath())).toBe(true);

      await stopForcefully(first);
    }, 60_000);

    it("takes over a lock left behind by a crashed process", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: false });
      const crashed = run(["--version"]);
      await crashed.waitForExit();
      mkdirSync(configDirectory(), { recursive: true });
      writeFileSync(
        lockPath(),
        JSON.stringify({
          pid: crashed.child.pid,
          hostname: hostname(),
          startedAt: "2026-12-13T08:00:00.000Z",
          token: "crashed-process-token",
        }),
      );

      const sync = run(["sync", "--once"]);
      const exitCode = await sync.waitForExit();

      expect(exitCode).toBe(0);
      expect(vaultFiles()).toEqual(["hello.md"]);
      expect(existsSync(lockPath())).toBe(false);
    }, 60_000);
  });

  describe("--json", () => {
    it("prints exactly one JSON object on stdout and keeps the spinner on stderr", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: true });

      const sync = run(["sync", "--once", "--json"]);

      expect(await sync.waitForExit()).toBe(0);
      const summary = JSON.parse(sync.stdout());
      expect(summary).toMatchObject({
        dryRun: false,
        pass: 1,
        exitCode: 0,
        problems: [],
        written: [{ uuid: RECORD.uuid }],
        deleted: [{ uuid: RECORD.uuid }],
      });
      expect(sync.stdout().trim().split("\n")).toHaveLength(1);
      expect(sync.output()).toMatch(/Deleted 1 records!/);
    }, 60_000);

    it("reports a held lock as a JSON failure with nothing on stdout", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: true });
      const first = run(["sync"]);
      await first.waitForOutput(PASS_SETTLED);

      const second = run(["sync", "--once", "--json"]);

      expect(await second.waitForExit()).toBe(1);
      expect(second.stdout()).toBe("");
      expect(second.output()).toMatch(/"reason":"sync_lock_held"/);

      await stopForcefully(first);
    }, 60_000);
  });

  describe("releasing the lock", () => {
    it("releases it after a normal one-shot sync", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: false });

      const sync = run(["sync"]);

      expect(await sync.waitForExit()).toBe(0);
      expect(existsSync(lockPath())).toBe(false);
    }, 60_000);

    it("releases it after a failed sync", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: false });
      const unreachable = server.baseUrl;
      await server.close();

      const sync = run(["sync", "--once"], unreachable);

      expect(await sync.waitForExit()).toBe(1);
      expect(existsSync(lockPath())).toBe(false);
      server = await startFakeMarkpostServer([], { autoSync: false });
    }, 60_000);
  });

  describe.skipIf(IS_WINDOWS)("Ctrl-C and SIGTERM", () => {
    it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
      "%s during a pass settles the written record and then exits, so the next run writes no duplicate",
      async (signal) => {
        server = await startFakeMarkpostServer([RECORD], { autoSync: true });
        const deleteHold = holdNext("DELETE /api/records");
        const first = run(["sync"]);
        await server.waitForRequest("DELETE /api/records");
        await first.waitForOutput(/->.*hello\.md/);

        first.child.kill(signal);
        await first.waitForOutput(/Finishing the current pass/);
        deleteHold.release();

        expect(await first.waitForExit()).toBe(0);
        expect(first.output()).toMatch(PASS_SETTLED);
        expect(server.pending()).toEqual([]);
        expect(existsSync(lockPath())).toBe(false);

        const next = run(["sync", "--once"]);
        expect(await next.waitForExit()).toBe(0);
        expect(vaultFiles()).toEqual(["hello.md"]);
      },
      60_000,
    );

    it("starts no new record when the signal arrives before anything was written", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: true });
      const fetchHold = holdNext("GET /api/records");
      const sync = run(["sync"]);
      await server.waitForRequest("GET /api/records");

      sync.child.kill("SIGINT");
      await sync.waitForOutput(/Finishing the current pass/);
      fetchHold.release();

      expect(await sync.waitForExit()).toBe(1);
      expect(sync.output()).toMatch(/Stopped before writing anything/);
      expect(vaultFiles()).toEqual([]);
      expect(server.pending()).toEqual([RECORD.uuid]);
      expect(existsSync(lockPath())).toBe(false);
    }, 60_000);

    it("exits at once on a second Ctrl-C and still frees the lock", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: true });
      holdNext("DELETE /api/records");
      const sync = run(["sync"]);
      await server.waitForRequest("DELETE /api/records");

      sync.child.kill("SIGINT");
      await sync.waitForOutput(/Finishing the current pass/);
      sync.child.kill("SIGINT");

      expect(await sync.waitForExit()).toBe(130);
      expect(existsSync(lockPath())).toBe(false);
    }, 60_000);

    it("exits immediately on Ctrl-C between passes instead of waiting for the next interval", async () => {
      server = await startFakeMarkpostServer([RECORD], { autoSync: true });
      const sync = run(["sync"]);
      await sync.waitForOutput(PASS_SETTLED);
      expect(existsSync(lockPath())).toBe(true);

      sync.child.kill("SIGINT");

      expect(await sync.waitForExit()).toBe(0);
      expect(existsSync(lockPath())).toBe(false);
    }, 60_000);
  });
});
