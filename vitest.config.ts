import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    env: { FIREWALL_LLM: "off", MANDATE_DATA_DIR: "data-test" },
  },
});
