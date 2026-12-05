import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

export default defineConfig({
  root: here,
  resolve: {
    alias: [
      {
        find: /^@internal\/api\/(.*)\.js$/,
        replacement: `${path.join(repoRoot, "apps/api/src")}/$1.ts`,
      },
      {
        find: /^@internal\/api\/(.*)$/,
        replacement: `${path.join(repoRoot, "apps/api/src")}/$1`,
      },
      {
        find: /^@internal\/worker\/(.*)\.js$/,
        replacement: `${path.join(repoRoot, "apps/worker/src")}/$1.ts`,
      },
      {
        find: /^@internal\/worker\/(.*)$/,
        replacement: `${path.join(repoRoot, "apps/worker/src")}/$1`,
      },
      {
        find: /^@internal\/adapters\/(.*)\.js$/,
        replacement: `${path.join(repoRoot, "packages/adapters/src")}/$1.ts`,
      },
      {
        find: /^@internal\/adapters\/(.*)$/,
        replacement: `${path.join(repoRoot, "packages/adapters/src")}/$1`,
      },
      {
        find: /^@internal\/core\/(.*)\.js$/,
        replacement: `${path.join(repoRoot, "packages/core/src")}/$1.ts`,
      },
      {
        find: /^@internal\/core\/(.*)$/,
        replacement: `${path.join(repoRoot, "packages/core/src")}/$1`,
      },
      {
        find: /^@rakazo\/contracts$/,
        replacement: path.join(repoRoot, "packages/contracts/src/index.ts"),
      },
      {
        find: /^@rakazo\/db$/,
        replacement: path.join(repoRoot, "packages/db/src/index.ts"),
      },
      {
        find: /^@rakazo\/adapter-kit$/,
        replacement: path.join(repoRoot, "packages/adapter-kit/src/index.ts"),
      },
      {
        find: /^@rakazo\/core\/node\/(.*)$/,
        replacement: `${path.join(repoRoot, "packages/core/src/node")}/$1.ts`,
      },
      {
        find: /^@rakazo\/core$/,
        replacement: path.join(repoRoot, "packages/core/src/index.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    include: ["ts/**/*.test.ts"],
    exclude: ["**/._*", "**/node_modules/**"],
    setupFiles: [path.resolve(repoRoot, "packages/testkit/src/pin-test-env.ts")],
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    isolate: true,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
