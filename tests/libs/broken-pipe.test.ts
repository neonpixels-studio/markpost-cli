import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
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
  const realStreams = [process.stdout, process.stderr];
  const originalListeners = realStreams.map((stream) =>
    stream.listeners("error"),
  );

  // The default-streams test attaches to this worker's real stdout and stderr.
  afterEach(() => {
    realStreams.forEach((stream, index) => {
      stream
        .listeners("error")
        .filter((listener) => !originalListeners[index].includes(listener))
        .forEach((listener) =>
          stream.removeListener("error", listener as () => void),
        );
    });
  });

  it("swallows EPIPE so a closed reader does not crash the process", () => {
    const stream = installOnFakeStream();

    expect(() => stream.emit("error", errorWithCode("EPIPE"))).not.toThrow();
  });

  it("swallows the EOF libuv reports for a closed pipe on Windows", () => {
    const stream = installOnFakeStream();

    expect(() => stream.emit("error", errorWithCode("EOF"))).not.toThrow();
  });

  it("does not swallow any other stream error", () => {
    const stream = installOnFakeStream();

    expect(() => stream.emit("error", errorWithCode("ENOSPC"))).toThrow(
      "write ENOSPC",
    );
  });

  it("covers stdout and stderr by default", () => {
    installBrokenPipeHandler();

    realStreams.forEach((stream, index) => {
      const added = stream
        .listeners("error")
        .find((listener) => !originalListeners[index].includes(listener));
      const handler = added as (error: NodeJS.ErrnoException) => void;

      expect(() => handler(errorWithCode("EPIPE"))).not.toThrow();
      expect(() => handler(errorWithCode("ENOSPC"))).toThrow("write ENOSPC");
    });
  });
});
