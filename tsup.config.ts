import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "mongo/index": "src/mongo/index.ts",
    "postgres/index": "src/postgres/index.ts",
    "sqlite/index": "src/sqlite/index.ts",
    "val/index": "src/val/index.ts",
    "auth/index": "src/auth/index.ts",
    "agent/index": "src/agent/index.ts",
    "rawly/index": "src/rawly/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: true,
  target: "node18",
  removeNodeProtocol: false,
});
