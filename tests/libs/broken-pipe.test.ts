import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { installBrokenPipeHandler } from "#src/libs/broken-pipe.js";

const errorWithCode = (code: string): NodeJS.ErrnoException => {
  return Object.assign(new Error(`write ${code}`), { code });
};

const installOnFakeStream = (): EventEmitter => {
  const stream = new EventEmitter();
  installBrokenPipeHandler([stream as unknown as NodeJS.WriteStream]);

  return stream;
};

describe("installBrokenPipeHandler", () => {
  it("swallows EPIPE so a closed reader does not crash the process", () => {
    const stream = installOnFakeStream();

    expect(() => stream.emit("error", errorWithCode("EPIPE"))).not.toThrow();
  });

  it("swallows the destroyed-stream error a later write reports", () => {
    const stream = installOnFakeStream();

    expect(() =>
      stream.emit("error", errorWithCode("ERR_STREAM_DESTROYED")),
    ).not.toThrow();
  });

  it("does not swallow any other stream error", () => {
    const stream = installOnFakeStream();

    expect(() => stream.emit("error", errorWithCode("ENOSPC"))).toThrow(
      "write ENOSPC",
    );
  });

  it("covers stdout and stderr by default", () => {
    const stdoutBefore = process.stdout.listenerCount("error");
    const stderrBefore = process.stderr.listenerCount("error");

    installBrokenPipeHandler();

    expect(process.stdout.listenerCount("error")).toBe(stdoutBefore + 1);
    expect(process.stderr.listenerCount("error")).toBe(stderrBefore + 1);
  });
});
