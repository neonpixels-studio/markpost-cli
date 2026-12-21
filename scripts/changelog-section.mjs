// Prints the body of one version's section from CHANGELOG.md, for use as the
// GitHub release notes. Fails if the version has no section, so a release is
// never created with empty notes.
//
// Usage: node scripts/changelog-section.mjs <version> [path/to/CHANGELOG.md]
// (run from the repository root when the path is omitted)
import { readFileSync } from "node:fs";

const DEFAULT_CHANGELOG = "CHANGELOG.md";
const VERSION_HEADING = /^## /;

function sectionFor(changelog, version) {
  const lines = changelog.split("\n");
  const start = lines.indexOf(`## ${version}`);
  if (start === -1) {
    return null;
  }

  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => VERSION_HEADING.test(line));
  const body = end === -1 ? rest : rest.slice(0, end);

  return body.join("\n").trim();
}

const version = process.argv[2];
if (!version) {
  console.error("Usage: node scripts/changelog-section.mjs <version>");
  process.exit(1);
}

const changelog = readFileSync(process.argv[3] ?? DEFAULT_CHANGELOG, "utf-8");
const section = sectionFor(changelog, version);
if (!section) {
  console.error(`CHANGELOG.md has no "## ${version}" section.`);
  process.exit(1);
}

console.log(section);
