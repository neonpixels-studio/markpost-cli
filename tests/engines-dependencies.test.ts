// Guards against a runtime dependency whose `engines.node` is narrower than
// the range this package declares: users on the excluded Node versions would
// get engine warnings (or a failed install under engine-strict).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type Version = [number, number, number];
// Half-open interval: `low` is included, `high` is excluded.
type Interval = { low: Version; high: Version };

type LockPackage = {
  dev?: boolean;
  engines?: { node?: string };
};

const NO_UPPER_BOUND: Version = [Infinity, 0, 0];

const readJson = (relativePath: string) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../${relativePath}`, import.meta.url)),
      "utf-8",
    ),
  );

const compareVersions = (left: Version, right: Version): number =>
  left[0] - right[0] || left[1] - right[1] || left[2] - right[2];

const parseVersion = (text: string): Version => {
  const [major = 0, minor = 0, patch = 0] = text.split(".").map(Number);

  return [major, minor, patch];
};

// A bare `22`, `22.18` or `22.18.0` matches only that major, minor or exact version.
const bareUpperBound = (text: string): Version => {
  const [major, minor, patch] = text.split(".").map(Number);

  if (minor === undefined) {
    return [major + 1, 0, 0];
  }

  if (patch === undefined) {
    return [major, minor + 1, 0];
  }

  return [major, minor, patch + 1];
};

// Supports the forms engines ranges use here: `^x.y.z`, `>=x.y.z`, `x.y.z`.
const parseComparator = (comparator: string): Interval => {
  const match = comparator.match(/^(\^|>=)?\s*(\d+(?:\.\d+){0,2})$/);

  if (!match) {
    throw new Error(`Unsupported engines comparator "${comparator}"`);
  }

  const low = parseVersion(match[2]);

  if (match[1] === ">=") {
    return { low, high: NO_UPPER_BOUND };
  }

  if (match[1] === "^") {
    return { low, high: [low[0] + 1, 0, 0] };
  }

  return { low, high: bareUpperBound(match[2]) };
};

const parseRange = (range: string): Interval[] =>
  range
    .split("||")
    .map((comparator) => parseComparator(comparator.trim()))
    .sort((left, right) => compareVersions(left.low, right.low));

const mergeAdjacent = (intervals: Interval[]): Interval[] =>
  intervals.reduce<Interval[]>((merged, interval) => {
    const previous = merged.at(-1);

    if (!previous || compareVersions(interval.low, previous.high) > 0) {
      return [...merged, { ...interval }];
    }

    if (compareVersions(interval.high, previous.high) > 0) {
      previous.high = interval.high;
    }

    return merged;
  }, []);

// True when every Node version allowed by `declared` is also allowed by `required`.
const rangeCovers = (required: string, declared: string): boolean => {
  const allowed = mergeAdjacent(parseRange(required));

  return parseRange(declared).every((wanted) =>
    allowed.some(
      (interval) =>
        compareVersions(interval.low, wanted.low) <= 0 &&
        compareVersions(interval.high, wanted.high) >= 0,
    ),
  );
};

const coversWithContext = (
  path: string,
  required: string,
  declared: string,
): boolean => {
  try {
    return rangeCovers(required, declared);
  } catch (error) {
    throw new Error(
      `${path} has an engines.node this test cannot parse ("${required}"): ${(error as Error).message}`,
      { cause: error },
    );
  }
};

// Everything reachable at runtime, including nested copies. Optional
// dependencies are included (they install on most platforms); only packages
// flagged `dev` (reachable solely from devDependencies) are skipped.
const runtimeEngines = (
  packages: Record<string, LockPackage>,
): [string, string][] =>
  Object.entries(packages)
    .filter(([path, entry]) => path && !entry.dev)
    .flatMap(([path, entry]): [string, string][] =>
      entry.engines?.node ? [[path, entry.engines.node]] : [],
    );

describe("runtime dependency engines", () => {
  it("every runtime package supports the whole declared engines.node range", () => {
    const declared: string = readJson("package.json").engines.node;
    const { packages } = readJson("package-lock.json");

    // Parse up front so a bad declared range is not blamed on a dependency.
    expect(
      () => parseRange(declared),
      `package.json engines.node: ${declared}`,
    ).not.toThrow();

    const unsupported = runtimeEngines(packages)
      .filter(
        ([path, required]) => !coversWithContext(path, required, declared),
      )
      .map(([path, required]) => `${path} requires ${required}`);

    expect(unsupported, `declared range: ${declared}`).toEqual([]);
  });

  it("walks the runtime packages in the lockfile", () => {
    const { packages } = readJson("package-lock.json");
    const paths = runtimeEngines(packages).map(([path]) => path);

    expect(paths).toContain("node_modules/@inquirer/core");
  });

  it("rangeCovers compares whole ranges", () => {
    const declared = "^22.18.0 || ^24.0.0 || >=26.0.0";

    expect(rangeCovers(">=23.5.0 || ^22.13.0", declared)).toBe(true);
    expect(rangeCovers("^22.13.0 || >=24.0.0", declared)).toBe(true);
    expect(rangeCovers("^22.22.2 || ^24.15.0 || >=26.0.0", declared)).toBe(
      false,
    );
    expect(rangeCovers(">=0.10.0", declared)).toBe(true);
    expect(rangeCovers(">= 12", declared)).toBe(true);
    expect(rangeCovers("^22.13.0 || ^24.0.0", declared)).toBe(false);
    expect(rangeCovers("22.18.0", "^22.18.0")).toBe(false);
    expect(rangeCovers("22.18", "^22.18.0")).toBe(false);
    expect(rangeCovers("22", "^22.18.0")).toBe(true);
  });

  it("names the package when its engines range cannot be parsed", () => {
    expect(() =>
      coversWithContext("node_modules/odd", "~22.18.0", "^22.0.0"),
    ).toThrow("node_modules/odd");
  });

  it("runtimeEngines skips only dev packages", () => {
    const engines = { node: ">=1.0.0" };

    expect(
      runtimeEngines({
        "": { engines },
        "node_modules/a": { engines },
        "node_modules/b": { engines, dev: true },
        "node_modules/c": { engines, optional: true } as LockPackage,
        "node_modules/d": { engines, devOptional: true } as LockPackage,
        "node_modules/e": {},
      }).map(([path]) => path),
    ).toEqual(["node_modules/a", "node_modules/c", "node_modules/d"]);
  });
});
