import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Only the tracked project's colocated specs are part of this package.
    // In particular, ignore nested checkouts created under `.claude/worktrees`.
    include: ['src/**/*.spec.ts'],
  },
})
