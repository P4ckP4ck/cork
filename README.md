# cork

**Local-first Kanban board, CLI, and live web UI built for human–agent collaboration.**

`cork` stores your project's backlog right alongside your code in `.cork/` as human-readable JSONC, ships a zero-dependency local web UI with real-time file sync, and gives coding agents a fast CLI so humans and agents always share one source of truth.

---

## Screenshots

### Board View & Multi-Project Sidebar
Fluid Kanban columns that expand to a multi-column card grid on smaller boards, collapsible column rails, drag-and-drop reordering for both tasks and columns, clamped long titles (`Show more` / `Show less`), and a collapsible left sidebar to switch across registered projects.

![cork Board View](docs/board-view.png)

### Grouped List View & Detail Side Pane
High-density grouped rows with inline description previews and a non-blocking right-hand Detail Side Pane (`>= 1040px`) with multiline title editing, live sync, and separated `Delete` / `Complete` actions.

![cork List View](docs/list-view.png)

### Compact Tiles View & Hover Preview (Dark Mode)
Bird's-eye grid view with priority accents, description/agent indicators, and a floating hover/focus preview card with full task context and quick actions.

![cork Tiles View in Dark Mode](docs/tiles-dark.png)

---

## Key Features

- **Local-first `.cork/` storage:** Active tasks live in `.cork/backlog.jsonc` (with self-documenting CLI hints); completed tasks archive to `.cork/archive.json` so neither humans nor agents burn context on history.
- **Instant complete-to-archive:** Checking off a task in the UI (or running `cork done <id>`) moves it out of `.cork/backlog.jsonc` immediately with one-click **Undo**, keeping the active backlog lean and token costs low for coding agents even across large task histories.
- **Three switchable views (`Board` · `List` · `Tiles`):** Press `V` or use the toolbar toggle. Fluid columns automatically fill available space and switch to a responsive card grid when wide; columns can be collapsed or reordered via drag-and-drop.
- **Single shared server & project switcher:** Running `cork` in additional repositories automatically registers them in `~/.cork/projects.json`, reuses the active local server, and opens the board in the collapsible **Projects** sidebar (`[`). Pass `--standalone` or `--port <n>` when you want an isolated instance.
- **One-click Agent Setup:** Inject or update tailored `cork` workflow instructions into `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`, or a custom markdown file directly from the UI (**Agent setup** button) or via `cork init-agent`.
- **Agent Questions & Clarifications:** Coding agents can post question cards in the **Questions** column (`cork ask ... --for <taskId> --by agent`) when a task needs human clarification, hold off on blocked tasks while continuing unblocked work, and resume once you reply in the UI or via `cork answer`.
- **Live SSE sync & Light/Dark themes:** Edits made by coding agents via the CLI or `.cork/backlog.jsonc` appear instantly in the browser.

---

## Installation

### Run with `npx` or install globally via `npm` (Node.js >= 18)

```bash
# Run directly in any project directory
npx cork

# Or install globally
npm install -g cork
cork
```

### Standalone Executables (Linux, macOS, Windows)

Prebuilt single-file executables (`cork-linux-x64`, `cork-macos-arm64`, `cork-windows-x64.exe`) are configured via [`.github/workflows/release.yml`](.github/workflows/release.yml) for tagged releases (`v*`), allowing usage without installing Node.js.

### Build from Source

```bash
git clone https://github.com/P4ckP4ck/cork.git
cd cork
npm install
npm run build

# Optional: link the `cork` command globally
npm link
```

---

## Quick Start

1. Navigate to your repository and start `cork`:
   ```bash
   cd your-project
   cork
   ```
   Fresh boards initialize `.cork/backlog.jsonc` with three default buckets (**Backlog**, **Bugs**, and **Questions**), register the project in `~/.cork/projects.json`, and open the UI in your browser.

2. Add agent instructions so AI coding assistants automatically discover and update the board:
   - Click **Agent setup** in the web UI header, **or**
   - Run `cork init-agent` in your project root (auto-detects existing `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`, or creates `AGENTS.md`).

---

## CLI Reference

```text
cork [serve] [--port <n>] [--no-open] [--standalone]
                                   Start board UI (reuses shared server unless --port or --standalone)
cork list [--json] [--open] [-c <category>] [-p <low|normal|high>] [--type task|question] [--unanswered] [--answered]
                                   List active tasks and questions
cork add "<title>" [-c <category>] [-p low|normal|high] [-d "<details>"] [--type task|question] [--for <id>] [--by agent]
                                   Add a new task
cork ask "<question>" [-d "<context>"] [--for <taskId>] [-p low|normal|high] [-c <category>] [--by agent]
                                   Create a question card for human clarification
cork answer <id> "<answer>"        Record a human answer on a question card
cork update <id> [--title ...] [--prio ...] [--cat ...] [--desc ...] [--type ...] [--for ...] [--answer ...]
                                   Update an existing task or question
cork done <id> [--keep] [--by agent]
                                   Mark a task or resolved question done and archive automatically
cork archive                       Move all done tasks to .cork/archive.json
cork reopen <id>                   Restore task back to active backlog
cork rm <id>                       Delete task from backlog or archive
cork archived [--search "..."] [--json]
                                   Search/list archived tasks (alias: history)
cork init-agent [file] [--update]  Add or update cork instructions for coding agents
cork relay [--port <n>] [--host <addr>] [--data <dir>] [--token <secret>] [--public-url <url>]
                                   Start self-hosted Mobile PWA & sync relay server
cork sync wizard                   Interactive guided mobile sync setup + QR code
cork sync setup --github --token <token> [--gist <id>] [--pwa-url <url>] [--no-auto-sync]
                                   Configure zero-server sync via private GitHub Gist
cork sync setup --url <url> --token <token> [--no-auto-sync]
                                   Configure connection to a cork relay server
cork sync qr [--json]              Show mobile pairing link & QR code
cork sync [--all] [--push-only] [--pull-only] [--json]
                                   Pull mobile ops and push project snapshot(s)
cork sync status [--json]          Show sync connection and per-project sync status
cork sync disconnect               Remove saved sync connection settings
cork push [--all] [--json]         Alias for cork sync --push-only
```

---

## Mobile App (Android APK & PWA) & Sync

Browse all registered projects, add tasks, and **answer agent questions** on your phone even when your workstation is powered off. Your local `.cork/backlog.jsonc` stays the single source of truth; the sync backend only mirrors board snapshots and queues atomic mobile operations (`ADD_TASK`, `UPDATE_TASK`, `COMPLETE_TASK`, `DELETE_TASK`) until your computer pulls and acknowledges them.

- **Android APK (`cork-android.apk`):** Built automatically by [`.github/workflows/android-apk.yml`](.github/workflows/android-apk.yml) and attached to GitHub Releases via [`.github/workflows/release.yml`](.github/workflows/release.yml). Includes a built-in **Scan QR Code** camera scanner (no GitHub Pages required — see [`mobile-app/README.md`](mobile-app/README.md)).
- **PWA (Android Chrome & iOS Safari):** Scan the pairing QR code with your phone camera, open in Chrome/Safari, and tap **Install App** / **Add to Home Screen**.

Click **Mobile sync** in the desktop web UI header (or run `cork sync wizard`) for a step-by-step guided setup with exact links, local QR code generation, and Android/iOS install instructions.

### Option 1: GitHub Gist + Android APK / GitHub Pages (Recommended — Zero Server, E2E Encrypted)

Works on Android and iOS with no server to run and works even when your computer is turned off. All board snapshots and mobile operations are **end-to-end encrypted (`AES-256-GCM`)** on your device before being written to your secret GitHub Gist, so neither GitHub nor anyone with the URL can read your tasks without the pairing key.

1. Create a GitHub token with the `gist` scope (or click **Mobile sync** → **GitHub Gist** in the web UI for a pre-filled 1-click link).
2. Run the setup (or complete the web UI wizard):

   ```bash
   cork sync setup --github --token <GITHUB_TOKEN>
   cork sync --all
   ```

3. Scan the printed QR code using the **Scan QR Code** button inside the Android app (`cork-android.apk`), or scan with your phone camera to install the PWA (**Install App** on Android Chrome / **Share → Add to Home Screen** on iOS Safari). The QR link carries the E2E decryption key in its URL `#fragment`.

### Option 2: Built-in Self-Hosted Relay + Tailscale (Private & Direct)

1. Start the built-in relay on an always-on machine (Raspberry Pi, NAS, home server) and expose it over HTTPS with Tailscale Serve (required for installing the PWA on iOS/Android, with zero open internet ports):

   ```bash
   cork relay --port 4180 --public-url https://your-machine.your-tailnet.ts.net
   tailscale serve --bg 4180
   ```

2. Pair your workstation using the printed setup command:

   ```bash
   cork sync setup --url https://your-machine.your-tailnet.ts.net --token <TOKEN>
   cork sync --all
   ```

3. Scan the printed QR code or open the `#pair=...` URL on your phone and tap **Add to Home Screen** (or **Install App**).

### Option 3: Docker

Use [`deploy/docker/docker-compose.yml`](deploy/docker/docker-compose.yml) to run `cork relay` in a container with persistent volume storage at `/data`.

### Option 4: Serverless (Cloudflare Workers + D1)

For zero server maintenance on Cloudflare's free tier, see [`deploy/cloudflare/README.md`](deploy/cloudflare/README.md).

---

## Keyboard Shortcuts (Web UI)

| Key | Action |
| --- | --- |
| `N` / `C` | Quick-add task in first column (supports inline `!high` / `!low`, `Shift+Enter` for full modal) |
| `/` or `Ctrl+K` | Focus search |
| `V` | Cycle view (`Board` / `List` / `Tiles`) |
| `[` | Toggle Projects sidebar |
| `1` / `2` | Switch `Board` / `Archive` tab |
| `Ctrl/Cmd+Enter` | Save open modal or Detail Side Pane |
| `Esc` | Close modal, popover, detail pane, or composer |
| `?` | Toggle keyboard shortcuts modal |

---

## Storage Layout

- `<project>/.cork/backlog.jsonc` — Active categories and open tasks (safe to commit to git).
- `<project>/.cork/archive.json` — Completed task history.
- `~/.cork/projects.json` (or `$CORK_HOME/projects.json`) — Global registry of projects opened with `cork`.
- `~/.cork/sync.json` & `~/.cork/sync-state.json` — Relay credentials, auto-sync preference, and idempotent operation state.

---

## License

[MIT](LICENSE)
