# cork

**Local-first Kanban board, CLI, and live web UI built for human–agent collaboration.**

`cork` stores your project's backlog right alongside your code in `.cork/` as human-readable JSONC, ships a zero-dependency local web UI with real-time file sync, and gives coding agents a fast CLI so humans and agents always share one source of truth.

---

## Contents

- [Screenshots](#screenshots)
- [Key Features](#key-features)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [CLI Reference](#cli-reference)
- [Mobile App and Sync](#mobile-app-and-sync)
  - [How Sync Works](#how-sync-works)
  - [Choosing a Sync Method](#choosing-a-sync-method)
  - [Option 1: GitHub Gist (Recommended)](#option-1-github-gist-recommended)
  - [Connecting Your Phone](#connecting-your-phone)
  - [Other Sync Options](#other-sync-options)
    - [Option 2: Tailscale and Built-in Relay](#option-2-tailscale-and-built-in-relay)
    - [Option 3: Docker](#option-3-docker)
    - [Option 4: Cloudflare Workers](#option-4-cloudflare-workers)
- [Keyboard Shortcuts (Web UI)](#keyboard-shortcuts-web-ui)
- [Storage Layout](#storage-layout)
- [License](#license)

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
- **Three switchable views (`Board` · `Pipeline` · `List` · `Tiles`):** Press `V` or use the toolbar toggle. Fluid columns automatically fill available space and switch to a responsive card grid when wide; `Pipeline` groups tasks across workflow stages (`Inbox` → `Triaged` → `Ready` → `In Progress` → `Review`) with drag-and-drop and one-click **Approve → Ready** and **Sign Off & Archive** actions.
- **Structured Triage, Opt-In Review Gate & Attachments (`.cork/attachments/`):** Separate raw capture (`inbox`), read-only agent triage (`cork triage`, pinning `files`, `acceptance`, `blastRadius`, and `verifyHint`), human approval (`ready`), and an **optional per-task review gate** (`needsReview` checkbox / `--needs-review`). Regular tasks archive directly when agents run `cork done --by agent`, while tasks marked `needsReview` (or submitted explicitly with `cork review`) pause in `review` for human sign-off. Attach logs or runtime JSON snapshots via `--attach` or `POST /api/tasks/:id/attachments` without bloating `.cork/backlog.jsonc`.
- **Single shared server & project switcher:** Running `cork` in additional repositories automatically registers them in `~/.cork/projects.json`, reuses the active local server, and opens the board in the collapsible **Projects** sidebar (`[`). Pass `--standalone` or `--port <n>` when you want an isolated instance.
- **One-click Agent Setup:** Inject or update tailored `cork` workflow instructions into `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`, or a custom markdown file directly from the UI (**Agent setup** button) or via `cork init-agent`.
- **Agent Questions & Clarifications:** Coding agents can post question cards in the **Questions** column (`cork ask ... --for <taskId> --by agent`) when a task needs human clarification, hold off on blocked tasks while continuing unblocked work, and resume once you reply in the UI or via `cork answer`.
- **Image Annotator Mode (Prune on Completion):** Capture screenshots via a global hotkey, **Snap**, **Share Screen**, clipboard paste, drag-and-drop, or `cork capture`, add point notes or bounding boxes in `.cork/annotations/<sessionId>/session.json`, and turn markup into tasks (**Create Task**) or let agents inspect via `cork annotations list --json`. Completing linked tasks (`cork done`) or running `cork annotations done` automatically prunes completed annotations, screenshot files, and empty sessions so images never bloat the repo.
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
cork [serve] [--port <n>] [--no-open] [--standalone] [--restart]
                                   Start board UI (reuses matching shared server unless --port, --standalone, or --restart)
cork list [--json] [--open] [-c <category>] [-p <hold|low|normal|high>] [--stage <inbox|triaged|ready|in_progress|review>] [--actionable] [--type task|question] [--unanswered] [--answered]
                                   List active tasks and questions
cork add "<title>" [-c <category>] [-p hold|low|normal|high] [--stage <stage>] [--needs-review] [-d "<details>"] [--files "a.ts,b.ts"] [--acceptance "..."] [--verify "..."] [--attach <file>] [--type task|question] [--for <id>] [--by agent]
                                   Add a new task
cork triage <id> [--desc "..."] [--files "a.ts,b.rs"] [--acceptance "..."] [--blast-state "..."] [--blast-ui "..."] [--blast-lifecycle "..."] [--verify "..."] [--needs-review|--no-needs-review] [--by agent]
                                   Populate triage metadata and move task to triaged (unless blocked)
cork move <id> <inbox|triaged|ready|in_progress|review>
                                   Move a task to a workflow stage
cork review <id> [--notes "..."] [--verify "..."] [--by agent]
                                   Optional: move task to review without archiving when manual verification is needed
cork ask "<question>" [-d "<context>"] [--for <taskId>] [-p hold|low|normal|high] [-c <category>] [--by agent]
                                   Create a question card for human clarification
cork answer <id> "<answer>"        Record a human answer on a question card
cork update <id> [--title ...] [--prio ...] [--stage ...] [--needs-review|--no-needs-review] [--cat ...] [--desc ...] [--files ...] [--acceptance ...] [--verify ...] [--notes ...] [--attach <file>] [--type ...] [--for ...] [--answer ...]
                                   Update an existing task or question
cork done <id> [--notes "..."] [--verify "..."] [--keep] [--force] [--by agent]
                                   Archive task/resolved question (with --by agent, routes tasks marked needsReview to review unless --force)
cork archive                       Move all done tasks to .cork/archive.json
cork reopen <id>                   Restore task back to active backlog
cork rm <id>                       Delete task from backlog or archive
cork archived [--search "..."] [--json]
                                   Search/list archived tasks (alias: history)
cork capture [--session <id>] [--target screen|window] [--json]
                                   Capture a screenshot into an image annotation session
cork annotations [list] [--session <id>] [--json]
                                   List active screenshot annotation sessions and markup
cork annotations done <sessionId> [<imageId> [<annotationId>]] [--keep-empty]
                                   Prune completed annotations, screenshots, or sessions (alias: rm)
cork annotations prune --for <taskId>
                                   Prune annotations and screenshots linked to a task ID
cork init-agent [file] [--update]  Add or update cork instructions for coding agents
cork relay [--port <n>] [--host <addr>] [--data <dir>] [--token <secret>] [--public-url <url>]
                                   Start self-hosted Mobile PWA & sync relay server
cork sync wizard                   Interactive guided mobile sync setup + QR code
cork sync setup --github --token <token> [--gist <id>] [--key <e2eKey>] [--pwa-url <url>] [--no-auto-sync]
                                   Configure zero-server E2E encrypted sync via GitHub Gist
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

## Mobile App and Sync

View all your projects, add tasks, create columns, filter questions, and **answer your coding agent's questions** from your phone — even when your computer is asleep or turned off.

### How Sync Works

Your computer always keeps the real board files (`.cork/backlog.jsonc`). Because your phone cannot connect directly to a turned-off computer, `cork` uses a small sync bridge between the two:

1. Your computer uploads a copy of your boards to your chosen sync method.
2. Your phone reads those boards and sends back any edits or answers you make (or saves them offline until you have a signal).
3. The next time `cork` runs on your computer, it automatically pulls your phone's changes into `.cork/backlog.jsonc` and refreshes your phone with the latest boards.

### Choosing a Sync Method

Pick whichever option matches how you like to host things:

| Sync Method | What it uses | Works when PC is off? | Best for |
| --- | --- | --- | --- |
| **[GitHub Gist](#option-1-github-gist-recommended)** *(Recommended)* | One private, encrypted file on your own GitHub account | Yes | **Most people.** Free, no server to set up, takes ~2 minutes. |
| **[Tailscale and Built-in Relay](#option-2-tailscale-and-built-in-relay)** | An always-on PC, Raspberry Pi, or NAS on your private Tailscale network | Yes *(while that host is on)* | Keeping everything on your own hardware with no third-party cloud storage. |
| **[Docker](#option-3-docker)** | A Docker container on your home server or VPS | Yes | People who already run Docker services. |
| **[Cloudflare Workers](#option-4-cloudflare-workers)** | Cloudflare's free serverless hosting + database | Yes | Running your own free cloud relay without using GitHub. |

> **Not sure which to choose?** Start with **GitHub Gist**. There is no server to maintain, it works on both Android and iPhone, and your tasks are **end-to-end encrypted (`AES-256-GCM`) on your device** before uploading — so even GitHub cannot read them.

### Option 1: GitHub Gist (Recommended)

All you need is a free GitHub account. The easiest way is through the built-in setup wizard in the web UI:

1. Open `cork` on your computer and click **Mobile sync** in the top-right corner.
2. Click **GitHub Gist (No Server Needed)**.
3. Click **Create Classic Token (pre-filled)**. GitHub opens with the single required permission (`gist`) already checked — scroll down, click **Generate token**, and copy it.
4. Paste the token back into `cork` and click **Verify & Push Projects**.

`cork` automatically creates one secret Gist on your GitHub account, encrypts and uploads all your registered boards, enables auto-sync, and displays a **QR code**. Next, follow [Connecting Your Phone](#connecting-your-phone) below.

<details>
<summary>Prefer the command line? (CLI alternative)</summary>

Run the interactive guided setup:

```bash
cork sync wizard
```

Or pass your GitHub token directly:

```bash
cork sync setup --github --token <GITHUB_TOKEN>
cork sync --all
```

You can show your QR code again anytime by clicking **Mobile sync** in the web UI or running `cork sync qr`.

</details>

> **Connecting a second computer later?** Open **Mobile sync** on your first computer, click **Copy Pairing Link**, and paste that link into the token box on the second computer — it transfers the Gist ID and encryption key automatically.

### Connecting Your Phone

Once your computer displays the QR code, choose how you want to use `cork` on your phone:

- **Android App (Recommended on Android):**
  1. On your phone, open [GitHub Releases](https://github.com/P4ckP4ck/cork/releases) and download `cork-android.apk` from the latest release.
  2. Tap the downloaded file to install it (allow "Install unknown apps" if Android asks).
  3. Open **cork**, tap **Scan QR Code**, and point your camera at the QR code on your computer screen.
- **Web App / Home Screen (iPhone, or Android without an APK):**
  1. Point your phone's regular camera at the QR code on your computer and open the link (**Safari** on iPhone, **Chrome** on Android).
  2. Add it to your home screen so it opens like a regular app:
     - **iPhone (Safari):** Tap **Share** (`□↑`) → **Add to Home Screen**.
     - **Android (Chrome):** Tap **Install App** (or open the `⋮` menu → **Add to Home screen**).

> **Why scan the QR code?** It copies your sync settings (and, for GitHub Gist, your private decryption key) directly from your screen to your phone so you don't have to type keys by hand.

> **Day-to-day syncing:** With **Auto-sync** enabled (on by default), your computer pulls phone edits and pushes updates automatically while `cork` is open. You can also click **Sync now** in the web UI header anytime, or run `cork sync` if you only use the CLI without opening the web UI.

*For developers building the Android APK from source, see [`mobile-app/README.md`](mobile-app/README.md).*

### Other Sync Options

If you prefer to run your own sync relay (a lightweight server that stays online to hold updates while your main laptop is off), use one of the options below.

#### Option 2: Tailscale and Built-in Relay

[Tailscale](https://tailscale.com/download) creates a private, encrypted network between your own devices without opening any ports to the public internet. Run `cork`'s built-in relay on an always-on machine (such as a Raspberry Pi, NAS, or home server) so your phone can sync directly over your private Tailscale network.

**Before you start:** Install Tailscale on both the always-on machine and your phone, and enable **MagicDNS** and **HTTPS** in your [Tailscale DNS settings](https://login.tailscale.com/admin/dns). *(Tip: clicking **Mobile sync** → **Tailscale + Built-in Relay** in the web UI detects Tailscale automatically and guides you through each step.)*

1. On your always-on machine, start the relay and expose it over private Tailscale HTTPS:

   ```bash
   cork relay --port 4180 --public-url https://your-machine.your-tailnet.ts.net
   tailscale serve --bg 4180
   ```

2. Connect your computer using the URL and token printed by `cork relay` (in the **Mobile sync** web UI wizard or via CLI):

   ```bash
   cork sync setup --url https://your-machine.your-tailnet.ts.net --token <TOKEN>
   cork sync --all
   ```

3. Scan the QR code on your phone (see [Connecting Your Phone](#connecting-your-phone)).

#### Option 3: Docker

If you already run Docker on a home server or VPS, you can host the built-in `cork relay` in a container with persistent storage at `/data`:

1. Start the relay using [`deploy/docker/docker-compose.yml`](deploy/docker/docker-compose.yml) and expose it over HTTPS (for example via Tailscale Serve or a reverse proxy).
2. Connect your computer via **Mobile sync** → **Cloudflare Workers / Docker / Existing Relay** (or `cork sync setup --url <HTTPS_URL> --token <TOKEN>` + `cork sync --all`).
3. Scan the QR code on your phone (see [Connecting Your Phone](#connecting-your-phone)).

#### Option 4: Cloudflare Workers

Deploy your own serverless relay on Cloudflare's free tier (Cloudflare Workers + D1) with no home server to keep running and no GitHub Gist required:

1. Follow the step-by-step setup in [`deploy/cloudflare/README.md`](deploy/cloudflare/README.md) (or expand the built-in Cloudflare guide inside **Mobile sync** → **Cloudflare Workers / Docker / Existing Relay**).
2. Connect your computer with the Worker URL and secret token, then scan the QR code on your phone (see [Connecting Your Phone](#connecting-your-phone)).

---

## Keyboard Shortcuts (Web UI)

| Key | Action |
| --- | --- |
| `N` / `C` | Quick-add task in first column (supports inline `!high` / `!low` / `!hold`, `Shift+Enter` for full modal) |
| `/` or `Ctrl+K` | Focus search |
| `V` | Cycle view (`Board` / `List` / `Tiles`) |
| `[` | Toggle Projects sidebar |
| `1` / `2` / `3` | Switch `Board` / `Archive` / `Annotator` tab |
| `←` / `→` | Previous / Next image (in Annotator) |
| `Ctrl/Cmd+Enter` | Save open modal or Detail Side Pane |
| `Esc` | Close modal, popover, detail pane, or composer |
| `?` | Toggle keyboard shortcuts modal |

---

## Storage Layout

- `<project>/.cork/backlog.jsonc` — Active categories and open tasks (safe to commit to git).
- `<project>/.cork/archive.json` — Completed task history.
- `<project>/.cork/attachments/` — Externalized context snapshots and task attachments.
- `<project>/.cork/annotations/<sessionId>/` — Active screenshot annotation sessions (`session.json` + images, pruned on completion).
- `~/.cork/projects.json` (or `$CORK_HOME/projects.json`) — Global registry of projects opened with `cork`.
- `~/.cork/sync.json` & `~/.cork/sync-state.json` — Relay credentials, auto-sync preference, and idempotent operation state.

---

## License

[MIT](LICENSE)
