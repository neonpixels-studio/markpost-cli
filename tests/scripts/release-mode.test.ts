import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(
  new URL("../../scripts/release-mode.mjs", import.meta.url),
);
const VERSION = "0.1.0-alpha.2";

describe("release-mode script", () => {
  let repository: string;
  let outputPath: string;

  beforeEach(() => {
    repository = mkdtempSync(join(tmpdir(), "markpost-release-mode-"));
    outputPath = join(repository, "github-output");
    writeFileSync(outputPath, "");
    writeFileSync(
      join(repository, "package.json"),
      JSON.stringify({ version: VERSION }),
    );
    mkdirSync(join(repository, ".changeset", "pre"), { recursive: true });
    writeFileSync(join(repository, ".changeset", "README.md"), "# Changesets");
    writeFileSync(join(repository, ".changeset", "config.json"), "{}");
    git("init", "--quiet");
    git(
      "-c",
      "user.name=Release Test",
      "-c",
      "user.email=release-test@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "--message",
      "init",
    );
  });

  afterEach(() => {
    rmSync(repository, { recursive: true, force: true });
  });

  function git(...args: string[]) {
    execFileSync("git", args, { cwd: repository, stdio: "ignore" });
  }

  function addChangeset(relativePath: string) {
    writeFileSync(
      join(repository, ".changeset", relativePath),
      '---\n"@markpost/cli": patch\n---\n\nFix a thing\n',
    );
  }

  function selectMode() {
    const result = spawnSync("node", [SCRIPT], {
      cwd: repository,
      encoding: "utf-8",
      env: { ...process.env, GITHUB_OUTPUT: outputPath },
    });

    return { ...result, output: readFileSync(outputPath, "utf-8") };
  }

  it("versions when a changeset is pending", () => {
    addChangeset("brave-dogs-sing.md");
    git("tag", `v${VERSION}`);

    const result = selectMode();
    expect(result.status).toBe(0);
    expect(result.output).toBe(`mode=version\nversion=${VERSION}\n`);
  });

  it("publishes when nothing is pending and the version is untagged", () => {
    const result = selectMode();
    expect(result.status).toBe(0);
    expect(result.output).toBe(`mode=publish\nversion=${VERSION}\n`);
  });

  it("does nothing when the version is already tagged", () => {
    git("tag", `v${VERSION}`);

    expect(selectMode().output).toBe(`mode=none\nversion=${VERSION}\n`);
  });

  it("ignores changesets already consumed by a prerelease", () => {
    addChangeset(join("pre", "brave-dogs-sing.md"));
    git("tag", `v${VERSION}`);

    expect(selectMode().output).toBe(`mode=none\nversion=${VERSION}\n`);
  });

  it("does not treat a tag for another version as released", () => {
    git("tag", "v0.1.0-alpha.1");

    expect(selectMode().output).toBe(`mode=publish\nversion=${VERSION}\n`);
  });

  it("fails without a package.json version", () => {
    writeFileSync(join(repository, "package.json"), "{}");

    const result = selectMode();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no "version"');
    expect(result.output).toBe("");
  });
});
