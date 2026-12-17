// A contributor's shell (direnv/.envrc) may export the settings the CLI reads.
// Clear them before every test so assertions about "not in env" hold locally
// exactly as in CI; tests that need a value set it themselves.
import { beforeEach } from "vitest";
import { ENV_NAMES } from "#src/libs/env.js";

beforeEach(() => {
  for (const { preferred, deprecated } of Object.values(ENV_NAMES)) {
    delete process.env[preferred];
    delete process.env[deprecated];
  }
});
