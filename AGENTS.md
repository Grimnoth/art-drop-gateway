# Agent instructions

## Deploying the review site

- Merge to `main` before deploying. The next deploy of `main` replaces anything that was not merged.
- Deploy only with `tools/deploy.sh`, from a clean checkout of `origin/main`. It refuses anything else and
  deploys a snapshot of that exact commit.
- Never run `wrangler deploy` directly, and never deploy from an unmerged branch or worktree.
- A deploy must not change secrets or the review password. Do not run `wrangler secret put` or
  `tools/deploy.sh --first-install` as part of a deploy; those are separate, explicit setup steps.
