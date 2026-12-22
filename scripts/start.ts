import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
process.chdir(fileURLToPath(new URL("../", import.meta.url)))
const children = ["dist/payment/index.mjs", "dist/api/index.mjs"].map((path) =>
  spawn(process.execPath, [path], { stdio: "inherit", env: process.env }),
)
let stopping = false
function stop(code: number) {
  if (stopping) return
  stopping = true
  for (const child of children) child.kill("SIGTERM")
  setTimeout(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }
  }, 5_000).unref()
  process.exitCode = code
}
for (const child of children) {
  child.on("error", (error) => {
    console.error("Service process failed to start:", error.message)
    stop(1)
  })
  child.on("exit", (code) => stop(code ?? 1))
}
process.on("SIGINT", () => stop(0))
process.on("SIGTERM", () => stop(0))
