## Project Backlog (cork)
This project uses `cork` for tasks, bugs, and ideas:
- **Active backlog:** `.cork/backlog.jsonc` (categories & open tasks).
- **Archive:** `.cork/archive.json` (completed tasks — do **not** read proactively, only when explicitly asked).
- **Prefer CLI commands** over editing JSONC directly (always inspect tasks with `cork list --json`, since plain `cork list` omits descriptions):
  - `cork list --json` — inspect active tasks with full descriptions
  - `cork add "<title>" -c "<category>" -p <low|normal|high> -d "<details>" --by agent` — log discovered bugs or follow-ups
  - `cork update <id> [--title "..."] [--prio <low|normal|high>] [--cat "<category>"] [--desc "..."]` — update task details
  - `cork done <id> --by agent` — proactively mark verified tasks done (automatically completes & archives)
