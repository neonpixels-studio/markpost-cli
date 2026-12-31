// Guards the supply-chain properties of the Changesets release workflow.
// The YAML is checked as text (no YAML parser dependency) because the
// properties are simple, line-level invariants.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SHA_PATTERN = /^[0-9a-f]{40}$/;

const workflow = readFileSync(
  `${REPO_ROOT}.github/workflows/release.yml`,
  "utf-8",
);
const ciWorkflow = readFileSync(
  `${REPO_ROOT}.github/workflows/ci.yml`,
  "utf-8",
);

const smokeTestScript = readFileSync(
  `${REPO_ROOT}scripts/smoke-test-pack.sh`,
  "utf-8",
);

// Any command that can run a dependency's install script, not just `npm ci`.
const INSTALL_COMMAND_PATTERN =
  /\b(?:npm (?:-\S+ (?:[^-\s]\S* )??)*(?:ci|clean-install|i|in|it|add|install\S*|update|up|upgrade|link|ln|dedupe|ddp|exec|x|rebuild|rb)|npx|pnpm|yarn|bun|corepack)\b.*$/gm;

function installCommands(source: string): string[] {
  return [...source.matchAll(INSTALL_COMMAND_PATTERN)].map((match) => match[0]);
}

// Splits the `jobs:` block into `{ name: body }` using the 2-space job keys.
function jobBodies(): Record<string, string> {
  const jobsBlock = workflow.split(/^jobs:\n/m)[1] ?? "";
  const bodies: Record<string, string> = {};
  const parts = jobsBlock.split(/^ {2}([a-z-]+):\n/m);
  for (let index = 1; index < parts.length; index += 2) {
    bodies[parts[index]] = parts[index + 1];
  }

  return bodies;
}

function runTagCheck(...args: string[]) {
  return runTagCheckWithEnv({}, ...args);
}

function runTagCheckWithEnv(env: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnSync("node", ["scripts/check-release-tag.mjs", ...args], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    env: { ...process.env, GITHUB_OUTPUT: "", ...env },
  });
}

describe("release workflow", () => {
  it("triggers only on pushes to main", () => {
    const triggers = workflow.split(/^on:\n/m)[1]?.split(/^\S/m)[0];
    expect(triggers).toBe("  push:\n    branches: [main]\n\n");
  });

  it("runs each phase only in the mode the select-mode job picks", () => {
    const bodies = jobBodies();
    expect(bodies["select-mode"]).toContain(
      "run: node scripts/release-mode.mjs",
    );
    expect(bodies["select-mode"]).toMatch(/fetch-depth: 0/);
    expect(bodies.version).toMatch(
      /needs: select-mode\n\s+if: needs\.select-mode\.outputs\.mode == 'version'/,
    );
    expect(bodies.verify).toMatch(
      /needs: select-mode\n\s+if: needs\.select-mode\.outputs\.mode == 'publish'/,
    );
  });

  it("pins every action to a full commit SHA", () => {
    const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map(
      (match) => match[1],
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const reference of uses) {
      expect(reference.split("@")[1]).toMatch(SHA_PATTERN);
    }
  });

  it("sets timeout-minutes on every job", () => {
    const bodies = jobBodies();
    expect(Object.keys(bodies).sort()).toEqual([
      "publish",
      "release",
      "select-mode",
      "verify",
      "version",
    ]);
    for (const body of Object.values(bodies)) {
      expect(body).toMatch(/^ {4}timeout-minutes: \d+$/m);
    }
  });

  it("has minimal top-level permissions and a concurrency guard", () => {
    const header = workflow.split(/^jobs:/m)[0];
    expect(header).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(header).not.toMatch(/id-token/);
    expect(header).toMatch(/^concurrency:/m);
  });

  it("grants id-token: write only to the publish job", () => {
    const bodies = jobBodies();
    for (const [name, body] of Object.entries(bodies)) {
      if (name === "publish") {
        continue;
      }

      expect(body, name).not.toMatch(/id-token/);
    }
    expect(bodies.publish).toMatch(/id-token: write/);
    expect(bodies.publish).toMatch(/needs: verify/);
  });

  it("keeps repository write access out of the publish job", () => {
    expect(jobBodies().publish).not.toMatch(/contents: write/);
  });

  it("tags and releases only after the release is staged", () => {
    const release = jobBodies().release;
    expect(release).toMatch(/needs: \[select-mode, verify, publish\]/);
    expect(release).toMatch(/contents: write/);
    expect(release).toContain("node scripts/changelog-section.mjs");
    expect(release).toMatch(
      /gh release create "v\$VERSION"[^\n]*--target "\$GITHUB_SHA"/,
    );
  });

  it("starts CI on the Version Packages branch it opens", () => {
    const version = jobBodies().version;
    expect(version).toMatch(/changesets\/action\/version@/);
    expect(version).toContain("script: npm run version-packages");
    expect(version).toContain(
      'gh workflow run ci.yml --repo "$GITHUB_REPOSITORY" --ref "$VERSION_BRANCH"',
    );
    expect(workflow).toMatch(/VERSION_BRANCH: changeset-release\/main/);
    expect(ciWorkflow).toMatch(/^ {2}workflow_dispatch:/m);
  });

  it("publishes with provenance and no long-lived token", () => {
    expect(jobBodies().publish).toMatch(/npm stage publish[^\n]*--provenance/);
    expect(workflow).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
  });

  // The npm trusted publisher is configured stage-only (a human approves
  // each release with 2FA), so a direct `npm publish` would be rejected.
  it("stages the release instead of publishing it directly", () => {
    const publishCommands = [
      ...jobBodies().publish.matchAll(
        /^\s+- run: (npm (?:stage )?publish.*)$/gm,
      ),
    ].map((match) => match[1]);

    expect(publishCommands).toHaveLength(1);
    expect(publishCommands[0]).toMatch(/^npm stage publish /);
  });

  it("publishes under the dist-tag computed by the verify job", () => {
    const bodies = jobBodies();
    expect(bodies.verify).toMatch(
      /dist-tag: \$\{\{ steps\.tag-check\.outputs\.dist-tag \}\}/,
    );
    expect(bodies.verify).toMatch(
      /id: tag-check\n\s+run: node scripts\/check-release-tag\.mjs "v\$VERSION"/,
    );
    expect(bodies.publish).toMatch(/npm stage publish[^\n]*--tag "\$DIST_TAG"/);
    expect(bodies.publish).toMatch(
      /DIST_TAG: \$\{\{ needs\.verify\.outputs\.dist-tag \}\}/,
    );
  });

  it("computes the dist-tag before installing dependencies", () => {
    const verify = jobBodies().verify;
    const tagCheck = verify.indexOf("scripts/check-release-tag.mjs");
    expect(tagCheck).toBeGreaterThan(-1);
    expect(tagCheck).toBeLessThan(verify.indexOf("npm ci"));
  });

  it("does not install dependencies or rebuild in the publish job", () => {
    const publish = jobBodies().publish;
    expect(publish).not.toMatch(
      /\b(?:npm (?:ci|clean-install|i|in|it|add|install\S*|run\S*|pack|exec|x|rebuild)|npx|pnpm|yarn|bun|corepack)\b/,
    );
  });

  // The smoke-test script runs inside the verify job, so it is held to the
  // same rule as the job's own steps.
  it("runs no dependency install scripts in the verify job", () => {
    expect(installCommands(jobBodies().verify)).toEqual([
      "npm ci --ignore-scripts",
    ]);
    expect(installCommands(smokeTestScript)).toEqual([
      'npm install -g --ignore-scripts "${tarballs[0]}"',
    ]);
  });

  it.each([
    "npm ci",
    "npm i -g some-tool",
    "npm update",
    "npm link",
    "npm dedupe",
    "npm --prefix tools ci",
    "npm --global install some-tool",
    "npx some-tool",
  ])("treats `%s` as an install command", (command) => {
    expect(installCommands(command)).toEqual([command]);
  });

  it.each(["npm run lint:ci", "npm pack --pack-destination out"])(
    "does not treat `%s` as an install command",
    (command) => {
      expect(installCommands(command)).toEqual([]);
    },
  );

  it.each([
    [
      "scripts/smoke-test-pack.sh",
      smokeTestScript,
      /if \[ "\$installed_version" != "\$expected_version" \]; then\n[^\n]*\n\s+exit 1\nfi/,
    ],
    [
      ".github/workflows/ci.yml",
      ciWorkflow,
      /\[ "\$installed_version" = "\$expected_version" \] \|\| \{[^\n]*exit 1; \}/,
    ],
  ])(
    "smoke-tests the packed CLI safely in %s",
    (_path, source, versionCheck) => {
      const installs = [...source.matchAll(/^\s*npm install -g .*$/gm)].map(
        (match) => match[0].trim(),
      );
      expect(installs).toEqual([
        'npm install -g --ignore-scripts "${tarballs[0]}"',
      ]);
      // Packing must keep scripts on: prepack is what builds dist/.
      expect(source).toContain('npm pack --pack-destination "$pack_dir"\n');
      expect(source).toContain("installed_version=$(markpost --version)");
      expect(source).toContain(
        `expected_version=$(node -p 'require("./package.json").version')`,
      );
      expect(source).toMatch(versionCheck);
    },
  );

  it("uploads the smoke-tested tarball from the verify job", () => {
    const verify = jobBodies().verify;
    const smokeTest = verify.indexOf("bash scripts/smoke-test-pack.sh");
    const upload = verify.indexOf("actions/upload-artifact@");
    expect(smokeTest).toBeGreaterThan(-1);
    expect(upload).toBeGreaterThan(smokeTest);
    expect(verify).toMatch(/name: release-tarball\n/);
    expect(verify).toMatch(/path: \$\{\{ runner\.temp \}\}\/pack\/\*\.tgz/);
    expect(verify).toMatch(/if-no-files-found: error/);
  });

  it("uploads from the directory the smoke-test script packs into", () => {
    expect(smokeTestScript).toContain('pack_dir="$temp_dir/pack"');
    expect(smokeTestScript).toContain('temp_dir="${RUNNER_TEMP:-');
    expect(smokeTestScript).not.toMatch(/rm -rf[^\n]*pack/);
  });

  it("publishes the downloaded tarball file, not the working tree", () => {
    const publish = jobBodies().publish;
    expect(publish).toMatch(
      /actions\/download-artifact@[^\n]*\n\s+with:\n\s+name: release-tarball\n\s+path: \$\{\{ runner\.temp \}\}\/release-tarball/,
    );
    expect(publish).toMatch(
      /npm stage publish "\$RUNNER_TEMP"\/release-tarball\/\*\.tgz /,
    );
    expect(publish.indexOf("download-artifact")).toBeLessThan(
      publish.indexOf("npm stage publish"),
    );
  });

  it("runs lint, typecheck, test:ci and the pack smoke test", () => {
    const verify = jobBodies().verify;
    for (const command of [
      "npm run lint:ci",
      "npm run typecheck",
      "npm run test:ci",
      "bash scripts/smoke-test-pack.sh",
    ]) {
      expect(verify).toContain(command);
    }
  });
});

describe("check-release-tag script", () => {
  const { version } = JSON.parse(
    readFileSync(`${REPO_ROOT}package.json`, "utf-8"),
  );

  it("passes when the tag matches package.json", () => {
    expect(runTagCheck(`v${version}`).status).toBe(0);
  });

  it("fails when the tag does not match package.json", () => {
    const result = runTagCheck("v999.0.0");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not match");
  });

  it("fails when no tag is given", () => {
    expect(runTagCheck("").status).toBe(1);
    expect(runTagCheck().status).toBe(1);
  });
});

describe("check-release-tag dist-tag", () => {
  let workspace: string;
  let outputPath: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "markpost-release-tag-"));
    outputPath = join(workspace, "github-output");
    writeFileSync(outputPath, "");
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  function checkVersion(version: string, tag = `v${version}`) {
    const packageJsonPath = join(workspace, "package.json");
    writeFileSync(packageJsonPath, JSON.stringify({ version }));
    const result = runTagCheckWithEnv(
      { GITHUB_OUTPUT: outputPath },
      tag,
      packageJsonPath,
    );

    return { ...result, output: readFileSync(outputPath, "utf-8") };
  }

  it("publishes a plain X.Y.Z release to latest", () => {
    const result = checkVersion("1.2.3");
    expect(result.status).toBe(0);
    expect(result.output).toBe("dist-tag=latest\n");
  });

  it("publishes an alpha prerelease to the alpha dist-tag", () => {
    const result = checkVersion("0.1.0-alpha.0");
    expect(result.status).toBe(0);
    expect(result.output).toBe("dist-tag=alpha\n");
  });

  it("uses the preid of any prerelease as the dist-tag", () => {
    expect(checkVersion("2.0.0-rc.3").output).toBe("dist-tag=rc\n");
  });

  it("rejects a prerelease whose preid is not a word", () => {
    const result = checkVersion("1.0.0-0");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("lowercase word");
    expect(result.output).toBe("");
  });

  it("rejects a version that is not semver", () => {
    const result = checkVersion("1.0");
    expect(result.status).toBe(1);
    expect(result.output).toBe("");
  });

  it("writes no output when the tag does not match", () => {
    const result = checkVersion("0.1.0-alpha.0", "v0.1.0-alpha.1");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not match");
    expect(result.output).toBe("");
  });
});
