import { parseNoteText } from "#src/libs/frontmatter.js";

// The argument that means "read the value from stdin", the standard CLI
// convention (`pbpaste | markpost push -`).
export const STDIN_ARGUMENT = "-";

// Label used in place of a file path in push output, since piped input has no
// filename.
export const STDIN_LABEL = "<stdin>";

const TITLE_HEADING_PATTERN = /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FRONTMATTER_FENCE = "---";
const CODE_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

export type ReadInput = () => Promise<string>;

export interface ParsedNote {
  title: string;
  content: string;
  tags: string[];
  tagsLineUnparseable?: boolean;
}

class StdinInputError extends Error {}

const TTY_ERROR =
  "Nothing piped to stdin. Pipe a note in (e.g. `pbpaste | markpost push -`) or pass a file path.";
const EMPTY_ERROR = "Stdin was empty; there is no note to push.";
const SECRET_TTY_ERROR =
  "Nothing piped to stdin. Pipe the value in (e.g. `pbpaste | markpost config set apiToken -`).";
const SECRET_EMPTY_ERROR = "Stdin was empty.";
const SECRET_INVALID_ERROR =
  "The value must be a single token with no spaces, line breaks, or control characters.";
const WHITESPACE_OR_CONTROL_PATTERN = /[\s\p{Cc}\p{Cf}]/u;

export interface ReadableInput {
  isTTY?: boolean;
  setEncoding(encoding: BufferEncoding): unknown;
  [Symbol.asyncIterator](): AsyncIterator<string | Buffer>;
}

// Reads the whole of stdin as UTF-8. Errors immediately on a terminal rather
// than blocking forever waiting for an EOF the user never sends.
export const readStdinText = async (
  input: ReadableInput = process.stdin,
  ttyMessage: string = TTY_ERROR,
): Promise<string> => {
  if (input.isTTY) {
    throw new StdinInputError(ttyMessage);
  }

  input.setEncoding("utf-8");
  let text = "";

  for await (const chunk of input) {
    text += chunk;
  }

  return text;
};

// Lines after any leading markpost frontmatter block, so a `title:` line or
// `---` rule is never mistaken for a heading.
const bodyLines = (rawContent: string): string[] => {
  const lines = rawContent.split(/\r?\n/);

  if (lines[0] !== FRONTMATTER_FENCE) {
    return lines;
  }

  const closingIndex = lines.indexOf(FRONTMATTER_FENCE, 1);

  return closingIndex === -1 ? lines : lines.slice(closingIndex + 1);
};

const headingTitle = (line: string): string | null => {
  const title = TITLE_HEADING_PATTERN.exec(line)?.[1].trim();

  return title || null;
};

// CommonMark: a fence closes on the same character, at least as long as the
// opener, with nothing after it but whitespace.
const closesFence = (
  openFence: string,
  fence: string,
  info: string,
): boolean => {
  return (
    fence[0] === openFence[0] &&
    fence.length >= openFence.length &&
    info.trim() === ""
  );
};

// The first level-1 heading outside a fenced code block, or null.
const firstHeading = (rawContent: string): string | null => {
  let openFence: string | null = null;

  for (const line of bodyLines(rawContent)) {
    const match = CODE_FENCE_PATTERN.exec(line);

    if (match && openFence === null) {
      openFence = match[1];
      continue;
    }

    if (match && openFence !== null) {
      openFence = closesFence(openFence, match[1], match[2]) ? null : openFence;
      continue;
    }

    const title = openFence === null ? headingTitle(line) : null;

    if (title) {
      return title;
    }
  }

  return null;
};

// Piped input has no filename, so the title is the first `# ` heading (which
// also covers markpost's own `# <title>` document layout), falling back to a
// timestamp so a headingless capture still pushes.
export const deriveStdinTitle = (
  rawContent: string,
  now: Date = new Date(),
): string => {
  return firstHeading(rawContent) ?? `Note ${now.toISOString()}`;
};

// Parses piped text exactly like a file's contents (same frontmatter and tag
// handling as readMarkdown), differing only in how the title is derived.
export const parseStdinNote = (
  input: string,
  now: Date = new Date(),
): ParsedNote => {
  const { rawContent, content, tags, tagsLineUnparseable } =
    parseNoteText(input);

  if (rawContent.trim().length === 0) {
    throw new StdinInputError(EMPTY_ERROR);
  }

  return {
    title: deriveStdinTitle(rawContent, now),
    content,
    tags,
    tagsLineUnparseable,
  };
};

// Reads stdin as a single secret value: surrounding whitespace (including the
// trailing newline) is dropped and empty input is an error. The error text is
// fixed so it can never carry the value.
export const readStdinSecret = async (
  readInput: ReadInput = () => readStdinText(process.stdin, SECRET_TTY_ERROR),
): Promise<string> => {
  const secret = (await readInput()).trim();

  if (!secret) {
    throw new StdinInputError(SECRET_EMPTY_ERROR);
  }

  return assertSingleValue(secret);
};

// Throws a fixed-text error (never the value) when a secret holds whitespace or
// invisible characters, which would only fail later as an opaque auth error.
export const assertSingleValue = (secret: string): string => {
  if (WHITESPACE_OR_CONTROL_PATTERN.test(secret)) {
    throw new StdinInputError(SECRET_INVALID_ERROR);
  }

  return secret;
};
