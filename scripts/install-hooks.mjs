import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"

function hasGitDirectory() {
  try {
    return lstatSync(".git").isDirectory()
  } catch {
    return false
  }
}

if (!process.env.CI && hasGitDirectory()) {
  try {
    mkdirSync(".vite-hooks", { recursive: true })
    writeFileSync(".vite-hooks/pre-commit", "#!/bin/sh\nnix develop --command vp run check\n")
    chmodSync(".vite-hooks/pre-commit", 0o755)
    execFileSync("git", ["config", "core.hooksPath", ".vite-hooks"], { stdio: "ignore" })
  } catch {
    // Skip hook configuration cleanly when git is unavailable or the repository is read-only.
  }
}
