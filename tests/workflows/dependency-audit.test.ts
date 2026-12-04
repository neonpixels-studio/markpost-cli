// The security workflow must call the shared reusable workflows at one pinned
// commit, with the same @neon-pixels/scripts version that is installed, and
// the audit allowlist must hold only reviewed, expiring entries.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readRepoFile = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );

const workflow = readRepoFile(".github/workflows/security.yml");
const REUSABLE_PATTERN =
  /uses:\s*neonpixels-studio\/packages\/\.github\/workflows\/[\w-]+\.yml@([0-9a-f]{40}) # \d/g;
const SCRIPTS_VERSION_PATTERN = /^\s*scripts-version:\s*["']?([^"'\s#]+)/gm;
const REUSABLE_WORKFLOW_JOB_COUNT = 2;
const ADVISORY_ID_PATTERN = /^GHSA(-[0-9a-z]{4}){3}$/;
const EXPIRY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

interface AllowlistEntry {
  id: string;
  package: string;
  reason: string;
  expires: string;
}

function jobBody(name: string): string {
  const jobs = workflow.split(/^jobs:\n/m)[1] ?? "";
  const match = new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n?|\\n)*)`, "m").exec(
    jobs,
  );

  return match?.[1] ?? "";
}

describe("security workflow", () => {
  it("calls the reusable gitleaks workflow", () => {
    expect(jobBody("gitleaks")).toMatch(
      /uses:\s*neonpixels-studio\/packages\/\.github\/workflows\/gitleaks\.yml@/,
    );
  });

  it("calls the reusable dependency audit over all dependencies with npm", () => {
    const body = jobBody("dependency-audit");

    expect(body).toMatch(/workflows\/dependency-audit\.yml@/);
    expect(body).toMatch(/package-manager:\s*npm\b/);
    expect(body).toMatch(/include-dev:\s*true\b/);
  });

  it("pins every reusable workflow to the same commit", () => {
    const shas = [...workflow.matchAll(REUSABLE_PATTERN)].map(
      (match) => match[1],
    );

    expect(shas).toHaveLength(REUSABLE_WORKFLOW_JOB_COUNT);
    expect(new Set(shas).size).toBe(1);
  });

  it("uses the installed @neon-pixels/scripts version in every scripts-version input", () => {
    const installed = JSON.parse(
      readRepoFile("node_modules/@neon-pixels/scripts/package.json"),
    ).version;
    const declared = JSON.parse(readRepoFile("package.json")).devDependencies[
      "@neon-pixels/scripts"
    ];
    const inputs = [...workflow.matchAll(SCRIPTS_VERSION_PATTERN)].map(
      (match) => match[1],
    );

    expect(declared).toBe(installed);
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs).toEqual(inputs.map(() => installed));
  });
});

describe("ci workflow", () => {
  it("runs np-check-action-pinning after installing dependencies", () => {
    const ci = readRepoFile(".github/workflows/ci.yml");

    expect(ci).toMatch(
      /- run: npm ci\n\s+- run: npx np-check-action-pinning\n/,
    );
  });
});

describe("audit-allowlist.json", () => {
  const entries: AllowlistEntry[] = JSON.parse(
    readRepoFile("audit-allowlist.json"),
  );

  it("is a JSON array", () => {
    expect(Array.isArray(entries)).toBe(true);
  });

  it("names a package, reason, and expiry date on every entry", () => {
    for (const entry of entries) {
      expect(entry.id).toMatch(ADVISORY_ID_PATTERN);
      expect(entry.package).toBeTruthy();
      expect(entry.reason).toBeTruthy();
      expect(entry.expires).toMatch(EXPIRY_PATTERN);
      expect(
        new Date(`${entry.expires}T00:00:00Z`).toISOString().slice(0, 10),
      ).toBe(entry.expires);
    }
  });

  it("holds exactly the reviewed entries", () => {
    // GHSA-fc5q (picomatch) was reported stale by np-audit-gate and removed.
    expect(entries.map((entry) => entry.id)).toEqual([]);
  });
});
