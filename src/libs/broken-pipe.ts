// A reader that closes early (`markpost push notes/ | head -1`) makes the next
// write to stdout or stderr fail with EPIPE. With no `error` listener Node
// rethrows that as an uncaught exception, which kills a command that logs
// between awaits (push, the autoSync loop) partway through its work. The
// reader no longer wants the output, so the failed write is dropped and the
// command carries on; its own exit code still reports the real result.

// A write to a closed pipe reports EPIPE on POSIX. libuv maps the equivalent
// Windows condition (ERROR_BROKEN_PIPE) to EOF, which Node surfaces as
// "write EOF". Writes after the stream is destroyed emit nothing further.
const CLOSED_READER_CODES = new Set(["EPIPE", "EOF"]);

const isClosedReaderError = (error: NodeJS.ErrnoException): boolean => {
  return CLOSED_READER_CODES.has(error.code ?? "");
};

const ignoreClosedReader = (error: NodeJS.ErrnoException): void => {
  if (isClosedReaderError(error)) {
    return;
  }

  // Any other failure on the stream is a real fault. Rethrowing from the
  // listener surfaces it as an uncaught exception, as if nothing listened.
  throw error;
};

export const installBrokenPipeHandler = (
  streams: NodeJS.WriteStream[] = [process.stdout, process.stderr],
): void => {
  streams.forEach((stream) => {
    stream.on("error", ignoreClosedReader);
  });
};
