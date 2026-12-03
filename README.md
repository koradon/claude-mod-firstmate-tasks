# firstmate-tasks

A Claude Code mod that adds a live-updating right-hand backlog panel (`Pane`) and an above-prompt summary bar (`AbovePrompt`) when running inside a `firstmate` home directory.

> **Note:** UI labels, status phases, and the `/zadania` slash command are currently in Polish.

## What it shows

The mod activates only when the session working directory (`cwd`) contains both `bin/fm-session-start.sh` and `data/backlog.md`.

- **Summary bar above the prompt (`AbovePrompt`):** Shown whenever the task panel is hidden and no survey is active. Displays total in-flight tasks, tasks awaiting decision, and counts for tasks currently validating or needing attention (`!`). Clicking it opens the panel.
- **Right-hand task panel (`Pane`, title `Zadania`):**
  - Parses `data/backlog.md` and groups tasks into five sections: **W toku** (`inflight`), **Do decyzji** (`decide`, including tasks with `hold:` or `kind: captain`), **Do wdrożenia** (`ready`), **Zablokowane** (`blocked`), and **Zrobione** (`done`, capped at the 5 most recent items).
  - Sub-groups items by repository/project and enriches in-flight tasks from `state/<id>.meta` and `state/<id>.status` with provider/model/effort/agent (`[harness · model · effort · agent]`), live phase (`pracuje`, `walidacja`, `wstrzymane`, `czeka na Ciebie`, `gotowe, PR czeka na merge`), and attention highlights.
  - Includes `secondmate` live workers by scanning `kind=secondmate` records in `state/*.meta` and reading their external `<home>/state/*.meta` and `*.status` files.
  - Decodes base64-encoded hold reasons (`hold: fm-hold-v1:...`) for display in expanded task descriptions.
  - Provides `+` buttons to insert `zadanie <id> ` into the prompt, expand/collapse task details, clickable PR/MR links (opened via `open <url>`), and a `schowaj` (hide) button whose preference is persisted in the plugin store.
- **Slash command & session resilience:** Registers `/zadania` to open the panel, polls every 3 seconds (`POLL_MS = 3000`), and automatically re-initializes polling, command registration, and pane state across `/clear` and session ID changes.

## Installation

Clone the repository and link (or copy) it into `~/.claude/mods/firstmate-tasks`:

```bash
git clone https://github.com/koradon/claude-mod-firstmate-tasks.git ~/git/claude-mod-firstmate-tasks
mkdir -p ~/.claude/mods
ln -s ~/git/claude-mod-firstmate-tasks ~/.claude/mods/firstmate-tasks
```

Restart or start a new Claude Code session inside your `firstmate` home directory to load the mod.

## Configuration

No environment variables are required. The mod activates automatically based on the session's `cwd`:

- `<cwd>/bin/fm-session-start.sh` — marker script indicating a `firstmate` home.
- `<cwd>/data/backlog.md` — Markdown backlog source.
- `<cwd>/state/*.meta` and `<cwd>/state/*.status` — per-task and `secondmate` worker metadata and status logs.

## Validation and tests

Run Claude Code's built-in validator and test runner from the repository root:

```bash
claude plugin validate .
claude plugin test .
```
