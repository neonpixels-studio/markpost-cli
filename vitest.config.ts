import { defineConfig, mergeConfig } from "vitest/config";
import preset from "@neon-pixels/vitest-preset/node";
import { fileURLToPath, URL } from "node:url";

export default mergeConfig(
  preset,
  defineConfig({
    test: {
      globals: true,
      include: ["tests/**/*.{test,spec}.{ts,js}"],
      setupFiles: [
        "tests/setup/isolate-git-env.ts",
        "tests/setup/isolate-markpost-env.ts",
      ],
    },
    resolve: {
      alias: {
        "#src": fileURLToPath(new URL("./src", import.meta.url)),
      },
    },
  }),
);
