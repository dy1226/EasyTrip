import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
    hookTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // 纯类型与进程入口不计入覆盖率。
      exclude: ["src/ports/**", "src/main.ts"],
      // 门槛只守住核心逻辑；适配器（pi / amap / web）需要真实外部依赖，单独放宽。
      thresholds: {
        lines: 55,
        functions: 75,
        branches: 70,
        statements: 55,
      },
    },
  },
  resolve: {
    alias: {
      "@": new URL("./src", import.meta.url).pathname,
    },
  },
});
