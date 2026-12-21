import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(
  new URL("../../scripts/changelog-section.mjs", import.meta.url),
);

const CHANGELOG = `# @markpost/cli

## 0.1.0-alpha.3

### Minor Changes

- Add a thing

## 0.1.0-alpha.2

### Patch Changes

- Fix a thing
`;

describe("changelog-section script", () => {
  let workspace: string;
  let changelogPath: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "markpost-changelog-"));
    changelogPath = join(workspace, "CHANGELOG.md");
    writeFileSync(changelogPath, CHANGELOG);
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  function section(version: string) {
    return spawnSync("node", [SCRIPT, version, changelogPath], {
      encoding: "utf-8",
    });
  }

  it("prints only the requested version's section", () => {
    const result = section("0.1.0-alpha.3");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("### Minor Changes\n\n- Add a thing\n");
  });

  it("prints the last section through the end of the file", () => {
    expect(section("0.1.0-alpha.2").stdout).toBe(
      "### Patch Changes\n\n- Fix a thing\n",
    );
  });

  it("does not match a version that is only a prefix of a heading", () => {
    const result = section("0.1.0-alpha");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no "## 0.1.0-alpha" section');
  });

  it("fails when the version has no section", () => {
    const result = section("9.9.9");
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });

  it("fails without a version argument", () => {
    expect(spawnSync("node", [SCRIPT], { encoding: "utf-8" }).status).toBe(1);
  });
});
