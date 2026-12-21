// Decides what .github/workflows/release.yml does for a push to main:
//   version: changesets are pending -> open or update the Version Packages PR
//   publish: no pending changesets and v<version> isn't tagged -> release it
//   none:    nothing to do
// The git tag, not the npm registry, marks a version as released: releases
// are only staged on npm until a maintainer approves them, so a registry check
// would stage the same version again on every push.
//
// Usage: node scripts/release-mode.mjs (run from the repository root)
// Writes `mode=<mode>` and `version=<version>` to $GITHUB_OUTPUT when set.
import { spawnSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";

const CHANGESET_DIRECTORY = ".changeset";
const NON_CHANGESET_FILES = new Set(["README.md"]);

function pendingChangesets() {
  return readdirSync(CHANGESET_DIRECTORY).filter(
    (file) => file.endsWith(".md") && !NON_CHANGESET_FILES.has(file),
  );
}

function readVersion() {
  const { version } = JSON.parse(readFileSync("package.json", "utf-8"));
  if (typeof version !== "string" || !version) {
    console.error('package.json has no "version" to release.');
    process.exit(1);
  }

  return version;
}

function tagExists(tag) {
  const result = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`],
    { encoding: "utf-8" },
  );
  if (result.error) {
    throw result.error;
  }

  return result.status === 0;
}

function selectMode(version) {
  if (pendingChangesets().length > 0) {
    return "version";
  }

  return tagExists(`v${version}`) ? "none" : "publish";
}

function writeOutput(outputs) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) {
    return;
  }

  const lines = Object.entries(outputs).map(
    ([key, value]) => `${key}=${value}`,
  );
  appendFileSync(outputPath, `${lines.join("\n")}\n`);
}

const version = readVersion();
const mode = selectMode(version);
writeOutput({ mode, version });
console.log(`Release mode: ${mode} (package.json version ${version}).`);
