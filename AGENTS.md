## Project Backlog (cork)
This project uses `cork` for tasks, bugs, ideas, and human clarifications:
- **Active backlog:** `.cork/backlog.jsonc` (categories, open tasks, and question cards).
- **Archive:** `.cork/archive.json` (completed items — do **not** read proactively, only when explicitly asked).
- **Prefer CLI commands** over editing JSONC directly (always inspect items with `cork list --json`, since plain `cork list` omits descriptions and answers):
  - `cork list --json` — inspect active tasks & questions with full context and answers
  - `cork add "<title>" -c "<category>" -p <low|normal|high> -d "<details>" --by agent` — log discovered bugs or follow-ups
  - `cork ask "<question>" [-d "<context/options>"] [--for <taskId>] [-p <low|normal|high>] --by agent` — ask the user a clarifying question (placed in `Questions`)
  - `cork update <id> [--title "..."] [--prio <low|normal|high>] [--cat "<category>"] [--desc "..."]` — update task details
  - `cork done <id> --by agent` — proactively mark verified tasks or acted-on answered questions done (automatically completes & archives)
- **Clarification & blocked-task workflow:**
  - Before starting work, inspect `type: "question"` cards via `cork list --json`.
  - If a task needs a human decision or clarification, **do not guess** — post a question card with `cork ask ... --for <taskId> --by agent`, then **hold off** on that task and continue other unblocked work.
  - Hold off on any task referenced by an unanswered question (`answer: ""`); never mark an unanswered question done.
  - When a question card has a non-empty `answer`, apply the user's answer (update/execute the linked task), then archive the resolved question with `cork done <id> --by agent`.
