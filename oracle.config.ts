import { defineConfig } from "vite-plus"
export default defineConfig({
  test: { include: ["test/oracle/**/*.test.ts"], maxWorkers: 1, testTimeout: 60_000 },
})
