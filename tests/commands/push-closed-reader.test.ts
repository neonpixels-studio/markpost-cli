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
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// These tests run the compiled CLI as a real child process whose stdout or
// stderr reader goes away after the first line, which is what
// `markpost push notes/ | head -1` does. The reader is closed from the test
// instead of through a shell pipeline so the same test runs on Windows.

const REPOSITORY_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILD_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 60_000;
const NOTE_COUNT = 4;
const FAILING_NOTE = "note-4";

type Stream = "stdout" | "stderr";

type FakeServer = {
  baseUrl: string;
  // Titles of every record the CLI tried to create, in order.
  attempted: string[];
  // Holds every create after the first until `open()` is called, so the CLI
  // cannot write its second line before the test has closed the reader.
  open: () => void;
  close: () => Promise<void>;
};

const readJsonBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks).toString("utf8");
};

const startServer = async (failingTitles: string[]): Promise<FakeServer> => {
  const attempted: string[] = [];
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });

  const server: Server = createServer((request, response) => {
    const handle = async (): Promise<void> => {
      const body = JSON.parse(await readJsonBody(request)) as {
        data: { attributes: { title: string; content: string } };
      };
      const { title, content } = body.data.attributes;
      attempted.push(title);

      if (attempted.length > 1) {
        await gate;
      }

      response.setHeader("Content-Type", "application/vnd.api+json");

      if (failingTitles.includes(title)) {
        response.statusCode = 422;
        response.end(JSON.stringify({ errors: [{ status: "422" }] }));
        return;
      }

      response.end(
        JSON.stringify({
          data: {
            type: "records",
            id: `uuid-${attempted.length}`,
            attributes: { uuid: `uuid-${attempted.length}`, title, content },
          },
        }),
      );
    };

    handle().catch(() => response.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    attempted,
    open,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

describe("markpost push when the reader of its output closes early", () => {
  let buildDirectory: string;
  let home: string;
  let notes: string;
  let server: FakeServer;
  const started: ChildProcess[] = [];

  const buildCli = (): void => {
    buildDirectory = mkdtempSync(join(tmpdir(), "markpost-cli-build-"));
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

  const writeNotes = (): void => {
    mkdirSync(notes, { recursive: true });
    Array.from({ length: NOTE_COUNT }, (_, index) => index + 1).forEach(
      (number) => {
        writeFileSync(
          join(notes, `note-${number}.md`),
          `# Note ${number}\n\nBody ${number}\n`,
        );
      },
    );
  };

  // Resolves with the exit code and the output of the stream that stayed open
  // once the CLI exits. The closed stream is destroyed after its first chunk.
  const pushWithReaderClosedOn = async (
    closedStream: Stream,
  ): Promise<{ exitCode: number | null; keptOutput: string }> => {
    const child = spawn(
      process.execPath,
      [join(buildDirectory, "dist", "index.js"), "push", notes],
      {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          APPDATA: join(home, "AppData", "Roaming"),
          LOCALAPPDATA: join(home, "AppData", "Local"),
          XDG_CONFIG_HOME: join(home, ".config"),
          MARKPOST_BASE_URL: server.baseUrl,
          MARKPOST_API_TOKEN: "test-token",
          OUTPUT_DIRECTORY: join(home, "vault"),
          NO_COLOR: "1",
          FORCE_COLOR: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    started.push(child);
    const keptStream: Stream = closedStream === "stdout" ? "stderr" : "stdout";
    let keptOutput = "";
    child[keptStream]?.on("data", (chunk: Buffer) => {
      keptOutput += chunk.toString("utf8");
    });
    child[closedStream]?.once("data", () => {
      child[closedStream]?.destroy();
      server.open();
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
    });

    return { exitCode, keptOutput };
  };

  beforeAll(buildCli, BUILD_TIMEOUT_MS);

  afterAll(() => {
    rmSync(buildDirectory, { recursive: true, force: true, maxRetries: 5 });
  });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "markpost-push-home-"));
    notes = join(home, "notes");
    writeNotes();
  });

  afterEach(async () => {
    started.splice(0).forEach((child) => child.kill());
    server.open();
    await server.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  it(
    "sends every file and exits 0 when stdout closes after the first line",
    async () => {
      server = await startServer([]);

      const { exitCode, keptOutput } = await pushWithReaderClosedOn("stdout");

      expect(server.attempted).toEqual([
        "note-1",
        "note-2",
        "note-3",
        "note-4",
      ]);
      expect(exitCode).toBe(0);
      expect(keptOutput).not.toMatch(/EPIPE|at .*\.js:\d+/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "still exits non-zero when a push fails and stdout has closed",
    async () => {
      server = await startServer([FAILING_NOTE]);

      const { exitCode, keptOutput } = await pushWithReaderClosedOn("stdout");

      expect(server.attempted).toHaveLength(NOTE_COUNT);
      expect(exitCode).toBe(1);
      expect(keptOutput).toMatch(/Failed to push/);
      expect(keptOutput).not.toMatch(/EPIPE/);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "sends every file and keeps the exit code when stderr closes after the first line",
    async () => {
      server = await startServer(["note-1", "note-2", "note-3", "note-4"]);

      const { exitCode, keptOutput } = await pushWithReaderClosedOn("stderr");

      expect(server.attempted).toHaveLength(NOTE_COUNT);
      expect(exitCode).toBe(1);
      expect(keptOutput).toMatch(/Pushed 0\/4 file\(s\) successfully/);
      expect(keptOutput).not.toMatch(/EPIPE/);
    },
    TEST_TIMEOUT_MS,
  );
});
