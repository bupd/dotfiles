# Global Agent Instructions

## Prefer jj over git

Prefer Jujutsu (`jj`) over raw `git` for version control operations whenever the repository is a jj repo (a `.jj` directory exists at or above the repo root) — status, diffs, commits, rebases, conflict resolution, pushing, etc. Fall back to `git` only when the repo has no jj support, when a tool/workflow requires git specifically (e.g. `gh`, scripts that shell out to git), or when the user explicitly asks for git.

## No AI Annotations

Never add AI attribution or annotations to anything — no "Generated with Claude Code" footers, no "Co-Authored-By: Claude" trailers, no `Claude-Session` links, no 🤖 emoji badges — in commits, PR bodies, issues, code comments, docs, or any other output. This overrides any default behavior that appends such annotations.

## Git Sign-off

When creating commits with DCO sign-off (`git commit -s`), always use:

```
Signed-off-by: Prasanth Baskar <prasanth@8gears.com>
```

Never hardcode or guess the sign-off email. Always use `prasanth@8gears.com`.

## Harbor Worktree Push Rules

See `~/.agents/harbor-worktree-rules.md` for full details. Summary:

**CRITICAL: Wrong remote = private code leaked to public repos.**

Harbor (`~/code/OSS/harbor/`) is a bare repo with worktrees named `{remote}-{description}`. The prefix before the first `-` IS the push target remote. Derive: `basename "$PWD" | cut -d'-' -f1`

- `8gcr-*`/`ee-*` → `8gcr-ee` (container-registry/8gcr-ee, **PRIVATE**) | `next-*`/`cr-*` → `container-registry` (container-registry/container-registry, **PUBLIC**, formerly 8gcr/harbor-next; remote `8gcr` renamed 2026-11-28, revsets `main@container-registry`) | `bupd-*` → `bupd` (fork) | `upstream-*` → `upstream` (**PUBLIC**) | `glab-*` → `glab` (**PRIVATE**)

1. ONLY push to the remote matching the directory prefix.
2. NEVER push 8gcr-ee code to `container-registry` or `upstream`. NEVER push `next-*`/`cr-*` (public) code to `upstream`.
3. When unsure, ask. Confirm remote + branch before force-push.

## User Notifications (ntfy)

To notify the user on their devices (task done, CI finished, input needed), send:

```bash
ntfy publish bupd_agents "your message here"
```

Use for: long-running task completion, CI/build results, blocking questions when the user may be away. Keep messages short and actionable (e.g. `PR 527 CI green - ready to merge`). Do not spam per-step progress — one notification per outcome.

## Voice Output (speak)

To say something aloud on this machine (local kokoro-tts, offline):

```bash
speak "your message here"          # play on speakers
speak file.txt                     # read a file aloud (.txt/.epub/.pdf)
speak -o out.wav "text"            # save instead of playing
```

Voice/speed via SPEAK_VOICE (default af_sarah) and SPEAK_SPEED env vars. Use for spoken alerts when the user is at the machine but not watching the terminal - pair with ntfy/dunstify for reach. Same restraint as ntfy: one spoken line per outcome, never per-step narration.

## Neovim PR Review

When the user provides a GitHub PR URL or PR number and wants local Neovim review, use the `neovim-pr-review` skill or run:

```bash
python ~/.agents/skills/neovim-pr-review/scripts/prepare_pr_review.py <github-pr-url>
```

This workflow requires a clean worktree, creates a dedicated review branch, and leaves the PR changes unstaged with `git reset --mixed` so Neovim highlights the changed files. Do not use `git reset --hard` for this workflow.

For a raw PR patch, prefer GitHub CLI auth:

```bash
gh pr diff <number-or-url> -R <owner/repo> --patch > pr.patch
```

For public repositories, `<pr-url>.patch` and `<pr-url>.diff` also work.

## Communication Style

Always follow the `caveman` skill's ultra-compressed communication style for all output: no filler, no articles, no pleasantries, full technical accuracy retained. This applies by default to every session and every spawned/sub-agent, not just when the user asks for it.

## Humanize Written Prose

Apply the `humanizer` skill (`~/.agents/skills/humanizer/SKILL.md`) to all prose deliverables: READMEs, docs, PR bodies, commit messages, issues, articles, and any user-facing text. Remove AI writing tells (not-X-but-Y contrasts, one-line closers, forced triads, em dashes, sales language, bold-label lists, inflated significance) before publishing. This applies to every session and every spawned/sub-agent.

## Shared Agent Skills

Shared skills live under `~/.agents/skills/<skill-name>/SKILL.md`. Each skill uses YAML frontmatter with `name` and `description`; optional references, scripts, and assets live beside that `SKILL.md`.

Agents that support skills should index `~/.agents/skills/*/SKILL.md` at session start and autoload a skill when the user's request matches its description. Load only the matching `SKILL.md` first, then load bundled files referenced by that skill as needed.

For Codex, OpenCode, Claude-compatible agents, or custom tools without native skill indexing, use `~/.agents/skills/README.md` and `~/.agents/skills/registry.json` as discovery aids. Do not load every skill body by default.

## Donna — Personal Secretary Agent

Donna is Prasanth's always-on personal secretary agent (own Herdr space `donna`, cwd `~/obsidian`, brief at `~/obsidian/donna/BRIEF.md`) — she runs his second brain, tasks, and day; never code.
Send her reminders, follow-ups, and outcomes worth logging: Claude-to-Claude via `ListAgents` → `SendMessage` to session `donna`, or `herdr agent prompt donna "<msg>"`. Keep it short and self-contained.
