# Harbor Worktree Push Rules

**CRITICAL: Wrong remote = private code leaked to public repos.**

Harbor (`~/code/OSS/harbor/`) is a bare Git repo with worktrees named `{remote}-{description}`.
The prefix before the first `-` in the directory name IS the Git remote to push to.

Derive remote: `basename "$PWD" | cut -d'-' -f1`

## Remotes

- `8gcr-*` and `ee-*` → `8gcr-ee` (container-registry/8gcr-ee — **PRIVATE**, commercial patches)
- `next-*` and `cr-*` → `container-registry` (container-registry/container-registry — **PUBLIC**, formerly 8gcr and harbor-next). NEVER push `8gcr-*`/`ee-*` work to `container-registry`.

Rename 2026-11-28 (8gcr-ee #798/#801): public repo container-registry/8gcr became `container-registry/container-registry`; local remote `8gcr` was renamed `container-registry`. Revsets use `main@container-registry`, pushes `--remote container-registry`, `gh -R container-registry/container-registry`. New workspaces use `cr-*` (OSS) and `ee-*` (commercial); existing `next-*`/`8gcr-*` keep their names, so for those two the prefix is NOT the remote name. There is no remote named `8gcr` any more. The git pre-push hook (8gcr-ee/hooks/oss_guard.py) classifies remotes by URL, but `jj git push` does not run git hooks.
- `bupd-*` → `bupd` (bupd/harbor — personal fork)
- `upstream-*` → `upstream` (goharbor/harbor — **PUBLIC**)
- `glab-*` → `glab` (8gears/container-registry/harbor — **PRIVATE**)

## Rules

1. ONLY push to the remote matching the directory prefix.
2. NEVER push 8gcr-ee code to `container-registry`, `upstream` or any public repo. NEVER push `next-*`/`cr-*` (public) code to `upstream`.
3. When unsure, ask before pushing.
4. Confirm both remote AND branch before any force-push.
