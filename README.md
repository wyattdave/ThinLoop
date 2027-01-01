# thinloop

A lightweight CLI-focused agent harness for Windows, designed for developers on smaller subscriptions. One `shell` tool, your workspace, and a web UI served from `127.0.0.1` by default, with optional paired LAN access. The shell runs with your Windows account's permissions.

## Why thinloop

- **Built for smaller subscriptions** — sign in directly with **GitHub Copilot**, **ChatGPT / Codex**, or **OpenCode Go** (no per-token API billing). Claude and Gemini subscriptions are not offered because their terms do not allow third-party harnesses.
- **Thin by design (inspired by [Microsoft FreeHand](https://microsoft.github.io/FreeHand/))** — a 241-word system prompt, one `shell` tool, and no MCP schemas inflating every turn. The model uses the CLIs already on your PATH (`gh`, `az`, `git`, `npm`, …) directly.
- **Schedule prompts & Babysit** — queue drafts to dispatch while you are away; if your allowance runs out mid-turn, **Babysit** checkpoints the turn and re-queues it automatically when your allowance resets.
- **Two-column split view** — an optional workbench layout that keeps your prompts on the left and live file totals, work-in-progress feed and response on the right, instead of a long chat transcript.

## Requirements

- Windows 10/11 and Node.js 24+
- Optional: GitHub CLI (`gh`) for GitHub Copilot sign-in (downloaded automatically on demand per-user into `%LOCALAPPDATA%\thinloop\gh` if not already installed).

Nothing else. The shell needs no setup: it runs Git Bash, which thinloop installs for you on demand — or built-in PowerShell in the meantime.

## Shell setup

The agent's `shell` tool prefers Git Bash and automatically falls back to native PowerShell (telling the model to use PowerShell syntax) when it is unavailable, so everything works out of the box. To get the full Git Bash experience there is nothing to install by hand:

- **Web:** Settings → Shell → **Install Git Bash** — downloads the official Git for Windows (PortableGit) release, per-user into `%LOCALAPPDATA%\thinloop`, with no admin rights, and pins it via `gitBashPath`. The running server switches to it immediately. The card appears only while Git Bash is missing; once it is active there is no Shell card.
- **Terminal:** `thinloop setup-gitbash` does the same headlessly.
- **Already have Git?** Point at it with `"gitBashPath": "D:/Apps/Git/bin/bash.exe"` in `%USERPROFILE%\.myharness\config.json`; standard install locations are detected automatically.

### Shell job output and timing

Foreground and detached shell-tool jobs default to `NO_COLOR=1`, `PAGER=cat`, and `GIT_PAGER=cat` when those variables are unset. Inherited values (including empty strings) and command-level overrides are preserved. The interactive terminal is unchanged.

Completed jobs keep raw `stdout.txt` and `stderr.txt` in the returned `jobDirectory`. Previews use up to 6 KiB and 80 lines per stream; each model-facing result shares an 8 KiB budget including JSON escaping, with more room for stderr on failures. If a very long absolute job path cannot fit, the model result uses `jobs/<job id>` relative to the session directory. Truncated failures may include up to three diagnostic lines from a bounded scan of stderr first, then stdout; `highlightsPartial` means the scan didn't cover both logs in full.

`timeoutMs` accepts 1–2,147,483,647 ms and covers the spawned shell until exit; it does not include command preparation, workspace change tracking, or preview formatting. `durationMs` measures from launch through completion or the termination wait. `timedOut` and `stopped` distinguish a timeout from cancellation, and `terminationFailed` means the shell was not observed exiting after a four-second grace period. Windows tree termination is best effort: even a confirmed shell exit does not guarantee that every descendant stopped. Neither the timeout nor the grace period is a hard end-to-end deadline. If termination could not be confirmed, logs may still be growing.

## Updates

thinloop checks npm for a newer version when it starts (and hourly afterwards). When one is available, a small **↑** badge appears next to the Settings button and the **Update** card at the top of Settings shows the current vs. new version with a link to [npm](https://www.npmjs.com/package/@wyattdave/thinloop) to read the release notes. A globally installed thinloop updates itself with one click (`npm install -g @wyattdave/thinloop@latest`, then restart). npx runs have nothing on disk to update: the card tells you to relaunch with `npx @wyattdave/thinloop@latest web` instead.

### Early Release (testers)

**Settings → About → Early Release** opts a global install into the npm `test` dist-tag. Early Release installs follow `npm install -g @wyattdave/thinloop@test`, so testers receive each release as soon as it is published to the test tag instead of waiting for the `latest` tag:

- With Early Release on, the ↑ badge and Update card only appear when the `test` tag publishes a newer version, and one-click updates install that test version.
- With Early Release off, only a newer `latest`-tag version ever shows as an update, so a test build never reappears as one.
- Toggling Early Release immediately re-checks the selected tag. When the newly selected tag has a different version than the running one, Thinloop installs it right away and a **Restart Thinloop** button appears next to the setting; when the tags agree it just says so.

The preference is saved in `%USERPROFILE%\.myharness\config.json` (`"updateChannel": "test"`) and survives restarts. To leave the program, switch Early Release off and Thinloop installs the current `latest` version the same way.

### Publishing and promoting builds (maintainers)

Run these commands in your own terminal from the ThinLoop checkout. If npm needs you to sign in, run `npm login --registry=https://registry.npmjs.org/` and retry. npm handles browser approval and MFA; the release script does not collect passwords, tokens, or codes.

```powershell
# On main with a clean working tree, choose a new unused version:
npm run release:test -- 0.12.7

# Later, after testing that exact build:
npm run release:stable -- 0.12.7
```

The test command bumps `package.json` and `package-lock.json` without creating a Git commit or tag, runs the tests, shows the tarball contents, and asks before publishing to the `test` tag. After publishing, review and commit the version bump. If you cancel or a check fails after the bump, review the two files and either commit the bump or revert it before retrying. If npm reports a write error, check `npm dist-tag ls @wyattdave/thinloop` before retrying; the registry may have received the write.

The stable command requires `test` to point to the exact version you specify. After confirmation it moves `latest` to the same published tarball without rebuilding or republishing. It does not change `test` or your local files. Neither command pushes to GitHub.

Test builds are public. These commands use normal versions so you can promote the exact artifact you tested. Default installs and ThinLoop's stable update channel follow `latest`, but a dependency range such as `^0.12.0` can also match a build tagged `test`.

### Updating or rolling back from the terminal

If the web UI cannot be used to trigger an update (or you want to roll back to an earlier release), manage the global install from PowerShell:

```powershell
# Update to the latest version
npm install -g @wyattdave/thinloop@latest

# Update to the current test-tag version (Early Release)
npm install -g @wyattdave/thinloop@test

# List published versions
npm view @wyattdave/thinloop versions

# Roll back to a specific older version (example: 0.11.7)
npm install -g @wyattdave/thinloop@0.11.7
```

If you use a Node version manager (such as `nvm-windows`) and `where.exe thinloop` points to a different npm prefix than `npm config get prefix` (for example `%APPDATA%\npm`), pass `--prefix` so you update the copy your shortcut launches:

```powershell
npm install -g --prefix "$env:APPDATA\npm" @wyattdave/thinloop@latest
# or roll back:
npm install -g --prefix "$env:APPDATA\npm" @wyattdave/thinloop@0.11.7
```

To try an older version without changing your global install, run it directly with `npx`:

```powershell
npx @wyattdave/thinloop@0.11.7 web
```

If a background workbench server is still running from the previous version and the UI shutdown button is unavailable, stop it before reopening the ThinLoop shortcut (your saved conversations and drafts are preserved):

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like '*thinloop*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

## Install and launch

Nothing installed? Run it straight from npm - the server opens a standalone browser window (Edge by default) without tabs or an address bar:

```powershell
npx @wyattdave/thinloop web
```

The package is **scoped** (`@wyattdave/thinloop`), so the installed command is simply `thinloop`. (Never `npx thinloop` without the scope - that name belongs to a different package on npm.)

Or install it globally:

```powershell
npm i -g @wyattdave/thinloop
thinloop web
```

Both bind to `127.0.0.1:4321` (falling back to later ports if busy) and print a private, token-bearing URL. `Ctrl+C` stops the server.

### Or let your current harness install it

Already using Copilot, Codex or another coding agent? Paste this prompt into it:

```text
Check https://www.npmjs.com/package/@wyattdave/thinloop for the latest install and shortcut instructions for ThinLoop on Windows. Verify Node.js 24+ and npm are installed, ask me whether I want an Edge or Chrome shortcut (and whether I want a Desktop icon as well as Start Menu), then run the global npm install and set up my chosen shortcut.
```

### Choose Your Browser (Install & Shortcut)

Install once so the shortcut targets a global copy that survives `npx` cache cleanup. Choose one PowerShell block:

**Chrome**

```powershell
npm install --global @wyattdave/thinloop
$env:BROWSER="chrome"; npx @wyattdave/thinloop shortcut
```

**Edge**

```powershell
npm install --global @wyattdave/thinloop
$env:BROWSER="edge"; npx @wyattdave/thinloop shortcut
```

For a Desktop icon as well as a Start Menu entry, run `thinloop shortcut --browser=chrome --desktop` (or `--browser=edge`). Rerun with the same destinations to change browsers or refresh an old icon. Both shortcuts use `%USERPROFILE%\.myharness\thinloop.ico`. `thinloop shortcut remove` removes both; `startmenu` remains an alias for `shortcut`.

`thinloop web` uses `--browser` first, then `THINLOOP_BROWSER`, then `BROWSER`, then `"browser"` in `%USERPROFILE%\.myharness\config.json`, and finally Edge. Shortcut setup saves an explicit flag or environment choice there and pins the selected browser in the shortcut. If Chrome is unavailable, ThinLoop tries Edge; if Edge is unavailable, it opens the Windows default browser.

The shortcut runs one local server without a console. Closing the window leaves it running, including scheduled drafts. Reopening the shortcut connects a new window to that server, or starts one if it stopped. Browser suspension and PC sleep do not request shutdown. When a window wakes, it reconnects and refreshes the conversation. If the process was terminated, reopen the Windows shortcut. Your saved conversations and drafts survive a restart.

To stop the server explicitly, use the power button beside the search icon and **Settings** in the local workbench. The search icon opens conversation search without replacing the shutdown control. **Restart Thinloop** in **Settings → About** or the **Update** card starts a fresh window. Global updates target the installation that launched the workbench, even when another npm prefix is first on PATH.

**Other launch modes** (npx is fine for a try-out; install globally before creating a Start Menu shortcut):

```powershell
npx --package=@wyattdave/thinloop -c "thinloop web --no-open"   # headless: skip opening a window
thinloop web --workbench         # same persistent, single-server mode as the Windows shortcut
thinloop web --no-open --stop-when-closed  # temporary server; stop after the last client leaves
thinloop                         # interactive terminal CLI
thinloop -p "Report the Node version using Git Bash."   # headless one-shot
```

Because the web UI ships a `manifest.json`, Edge can also pin it: open the URL in Edge and choose **Install** to keep a standalone app window of your own.

### Workbench preferences and stopped prompts

Settings sections start collapsed. Appearance, layout, model choices, pins, and other workbench preferences are saved in `%USERPROFILE%\.myharness\config.json` and shared by browsers connected to this workbench. Unsent composer text and prompt history stay in the browser.

If you spot a mistake while a turn is running, click **Stop**. Once the turn has stopped, use the pencil next to the prompt if the turn made no tracked file edits. **Resubmit prompt** replaces the stopped turn and its partial response in the same conversation, keeping earlier context and the original attachments. Actual prompt cache hits depend on the provider.

### Pair a phone or tablet on private Wi-Fi

By default only `127.0.0.1` listens. Run `thinloop web --lan` to open an additional IPv4 listener for this run, or enable **Settings → Remote / LAN** on the PC to save that choice for future launches. Allow the displayed port on **Private** networks only in Windows Defender Firewall. Use trusted Wi-Fi: HTTP does not encrypt the pairing URL, device cookie, or commands. A paired device can run commands with your Windows account's permissions.

In **Settings → Remote / LAN**, choose **Open in mobile browser**. Scan the QR code with the phone’s camera and open the result. The QR includes a one-time pairing code, so there’s nothing to type. The latest QR works once within five minutes, and a link-preview request does not redeem it. If the code has expired or already been used, generate and scan a fresh QR.

The browser keeps an HttpOnly cookie; ThinLoop stores its hash and device metadata in `%USERPROFILE%\.myharness\devices.json`. Use **Refresh devices** to see new pairings, **Revoke** to disconnect a device, or **Revoke All / Disable LAN** to forget all devices and close the LAN port.

## Sign in to a provider

The default provider is **ChatGPT / Codex**:

```powershell
thinloop login   # OpenAI device flow: open the URL, enter the code, authorize
```

Alternatives, in the CLI (`thinloop login copilot`) or in the web UI under **Settings → Providers**:

- **GitHub Copilot** — *Sign in with GitHub* through the installed `gh` CLI.
- **OpenCode Go** — *Connect* for the OpenCode Console device PIN flow (the modal shows a one-time PIN and a *Copy PIN & Open Browser* button), or *Use an API key instead* to paste a key that is validated against `/v1/models` before it is saved. Reasoning levels come from the model catalog, so the effort picker offers exactly the levels each model declares. **Disconnect** removes the stored login.

Credentials live in `%USERPROFILE%\.myharness\auth.json`, written through a user-only Windows ACL. Removing the file forgets the sign-ins.

An OpenAI-compatible endpoint remains available to the CLI only: `thinloop --provider compatible --api-base URL --api-key-env NAME` (or `THINLOOP_PROVIDER` / `THINLOOP_API_BASE`), useful for local model servers; it never appears in the web UI's provider list.

## The web workbench

- **Composer** — each conversation remembers its provider, model and reasoning effort. `Enter` sends or steers a running turn. Changing any of those settings queues the next message separately instead of steering the previous model; `Ctrl+Enter` queues a follow-up turn — queued prompts wait in a box above the input, where one click pulls a prompt back into the composer for editing or cancels it; `Shift+Enter` inserts a newline. Assistant replies render as Markdown (headings, lists, tables, fenced code, links).
- **Inbox / Drafts / Archive / Projects** — the sidebar treats conversations like mail: the icon identifies the saved provider, the project is the sender, the opening prompt is the subject, the status line shows progress; in **Drafts**, scheduled drafts highlight blue and plain drafts green. The archive icon hides a conversation without deleting it; the **Archive** view restores it.
- **Hide project** — expand a project under **Projects** and select **Hide project…** to archive all its conversations and hide the project. To bring it back, use **Choose folder…**, select the same folder, and send the first message in a new conversation. The previous conversations stay in **Archive**.
- **Filter search** — `Ctrl+K` focuses the sidebar search; it matches conversation **prompt text** (not just titles), narrows by project, and shows a ten-row scrollable list with snippets.
- **Draft & Schedule** — *Draft* saves the composer; *Schedule* dispatches it later while the server runs. Opening a scheduled draft keeps the schedule and turns the button into **Unschedule**. **Babysit** checks the provider every minute while a turn is waiting for credits and resumes it as soon as the provider reports credits are available.
- **Terminal** — `Ctrl+J` toggles an interactive PowerShell panel. Each project has its own session in the current window, separate from model commands. Hiding it keeps commands running; refreshing or closing the window ends the sessions. Use Tab for completion, ↑ for history, Ctrl+click to open links, and Ctrl+C to copy a selection or interrupt a command. Drag the top edge to resize. Interactive commands like `npm login` can wait for browser authentication without a 30-second cutoff.
- **Side panel** — tabs for **Changes**, **Files**, **Git** (staging, commits, and syncing local `main` with `origin/main` via fast-forward-only pulls and non-force pushes), **Usage** (subscription allowances, including a monthly pacing bar for Copilot Coding; the top bar prioritizes Weekly for Codex, Coding for Copilot and rolling for OpenCode Go), **Preview** (launch or open a local workspace in a sandboxed browser panel) and **Conversation** (view context, copy transcript, export JSON).
- **Settings** — provider accounts with status pills and live model discovery, model visibility shared across browsers and saved in `config.json` (existing visibility is imported when you open the previous browser and address), skills with a folder shortcut, appearance (dark/light/system), and **About** with the version, release date and the system prompt. **Power** (Windows) sets when the computer stays awake: sleep normally (default), stay awake while a conversation is active, or stay awake while the workbench is open — the display can still turn off and manual sleep always works.
- **Usage metrics** (Settings → Providers) — explore saved conversations, tokens in/out, turn run time, and recorded file changes. Click a provider slice, model bar, or project bar to cross-filter the report. Projects are labeled using their root `package.json` name when available, otherwise their folder name.

Hover a sent message to see its provider, model and reasoning setting. Conversation errors appear inline. Scheduled cards show the local run time, plus the date for other days. On desktop, drag either sidebar divider to resize it; the browser remembers the widths. On mobile, opening a conversation shows **Latest** with its newest prompt and response. Use **Compose** to reply or **Prompts** and **Responses** to browse the history.

Right-click a conversation (or use its **⋯** button) for **Copy ID** and **Start after**. Paste a copied ID into a prompt to include recent text from that conversation; attachments and tool output are not included. **Start after** opens a new composer with the source selected. Write a prompt and click **Queue**. You can also paste the ID into **Schedule → Use conversation trigger** in a new chat. The workbench starts the new chat once the source is complete and its queue is empty, or on the next scheduler check if the source is already complete. It does not fire while the source is stopped, failed, or waiting for input. The workbench must be running to dispatch the trigger. Until it starts, you can remove the trigger with **Unschedule** or delete it from **Drafts**.

**Changes** lists files changed during this conversation’s shell commands. Select a filename to see its recorded patches in the main pane. Tracking starts with commands run on this version; the separate terminal and older chats have no historical patches. Concurrent external edits during a command can be included. Patches live under the session’s `jobs` directory and may contain sensitive file content. Dependency and VCS folders are skipped, and large or binary files may only have a status. **Git** still shows the whole working tree.

Type `/` at the start of a prompt to filter skills and commands (manual and child skills included), or `@` to filter project files. `/` with no text lists every discoverable skill the same way `@` lists files; Enter on the `skills` entry lists them in the notice bar, and Ctrl+Enter opens **Settings → Skills** to manage them. Use ↑/↓ and Enter or Tab to insert a match; Esc dismisses the list. Paste an image into the composer to see its thumbnail and an `@image-1` reference. Images are numbered in order and saved with drafts. If a model reports that only text is allowed, ThinLoop retries without earlier images but keeps them in the transcript. New image attachments require a vision model. Use a draft’s delete button to discard it or cancel its scheduled send.

The Windows Start Menu shortcut reopens the workbench that owns a running turn. Closing the last window lets active and queued turns finish before automatic shutdown.

**Interrupted workbench turns recover automatically, even with Babysit off.** If a model connection drops or sends no data for two minutes, ThinLoop retries transient failures after 2, 8 and 30 seconds. If the connection is still unavailable, it saves the turn and waits five minutes before trying again. The chat shows the next retry time; `/undo` cancels a waiting retry.

After a process exit, opening ThinLoop resumes a checkpointed turn in its original conversation with the same model. Finished replies and confirmed shell commands are not replayed. If a shell command was launched but its result cannot be verified, the conversation shows **Input required** and identifies the command. Babysit remains optional for exhausted subscription credits. Recovery begins with turns started on this version; it does not launch ThinLoop while Windows is asleep or the application is closed.

The chat groups consecutive shell commands into a collapsed row. Expand it to read the full commands. During a turn the composer shows the current activity: waiting for the model, running a command, or writing a reply. Models that stream a public reasoning summary can show it here and in the work feed. Turn off **Settings → Conversation → Show reasoning summaries** to hide the summaries and stop requesting optional summaries on new turns. Displaying them does not consume tokens, but generating them can add output depending on the provider. This does not change the model’s reasoning effort.

While a conversation is running, **■ Stop** in its composer cancels the model response or foreground shell command and clears that conversation’s queued and steering messages. You can then send another message in the same thread. Already completed actions and previously detached background jobs are unaffected.

Composer prefixes: `/<skill-name>` loads a skill, `!command` runs the workspace shell directly, `@path` attaches a file or folder listing, `@diff` attaches Git changes, `#rule` saves a project memory, `/mcp` lists configured MCP prompts.

### Preview a local app

Choose **Workspace overview → Launch local** to start the current workspace and open it in **Preview**. The Preview toolbar also has **Launch local**, **Shutdown local**, and **Open in default browser**, alongside reload and phone-width controls. Shutdown stops only the server ThinLoop started for that workspace. You can switch projects without stopping a preview, and shutting down ThinLoop stops all managed previews. These controls are for the local workbench, not paired LAN devices.

- **Vite and other Node projects:** ThinLoop runs the first available `dev`, `start`, or `serve` script from `package.json`. It detects npm, pnpm, Yarn, or Bun from `packageManager` or a lockfile, and looks for the localhost URL in the script output or on the assigned `PORT`. Install the project's dependencies before launching; ThinLoop does not install or build anything automatically.
- **Static HTML or built sites:** If there is no launch script, ThinLoop looks for `index.html` or `index.htm` in the workspace root, `dist`, `build`, and `public`, in that order. It serves the selected directory on loopback, including CSS, JS, images, and other web assets. It does not add SPA route rewrites; use a dev server for that.
- **Other build tools, backends, or monorepos:** Add `.thinloop-preview.json` to the workspace root to override detection. For example, `{"directory":"dist","entry":"app.html"}` serves a built folder. `{"command":"python -m http.server 8000 --bind 127.0.0.1","url":"http://127.0.0.1:8000/"}` runs a custom server. `url` can be omitted if the command honors `HOST` and `PORT` or prints its localhost URL. Keep the command in the foreground and bind to loopback. **Launch local** executes project code as your user; use it only in workspaces you trust.
- **Already running or blocked in the panel:** Enter an HTTP `localhost` or `127.0.0.1` URL in Preview and press Enter. If an app blocks embedding (for example, with `X-Frame-Options` or a `frame-ancestors` policy), use **Open in default browser**. Native apps do not run inside a browser.

## CLI usage

```powershell
thinloop                       # interactive; /help lists commands
thinloop -c -p "Follow up."    # continue the latest conversation in this folder
thinloop --resume <session-id> -p "…"
thinloop skills                # list discovered skills
thinloop trust|untrust [folder]
```

Slash commands inside a session: `/model`, `/effort`, `/theme`, `/context`, `/undo`, `/skills`, `/<skill-name>`, `/quit`.

## Skills, trust and instructions

The model is instructed to stay in the conversation’s project folder and ask before accessing a specific path outside it. This is a model instruction, not an enforced filesystem sandbox: Git Bash and PowerShell still run with your Windows account’s permissions.

Edit `%USERPROFILE%\.myharness\instruction.md` to customize the instructions appended to the system prompt. It is created blank, so nothing is added to the model's context unless you write something. `## Code standards` applies to every model turn. `## Setup` applies only to the first turn of a new conversation when you check **Setup** beside the folder picker. This choice is saved with drafts, including scheduled ones.

In **Settings → Skills**, edit a skill and select its **Parent skill** (or add `parent: parent-name` to the YAML). Only top-level skills are advertised initially. Invoking a parent or reading its `SKILL.md` with frontmatter reveals its immediate children. This controls discovery, not file permissions; you can still invoke a child directly with `/`.

Global skills live in `%USERPROFILE%\.myharness\skills\<name>\SKILL.md`; trusted workspaces also scan `.agents\skills` and `.myharness\skills`. A skill is YAML frontmatter plus Markdown:

```markdown
---
name: cli-version
description: Check the version of an installed CLI.
---
Run the requested CLI's version command and report the output.
```

`thinloop trust <folder>` enables that folder's `AGENTS.md`/`CLAUDE.md` instructions and project skills (discovery only — it never restricts shell permissions). Optionally add `%USERPROFILE%\.myharness\tools.json` with one-line CLI notes, or `mcpServers` / custom `commands` entries in `config.json` for MCP prompts and slash-command macros.

Three starter skills install to the global folder on first run: **windows-shell** (Git Bash guidance), **playwright** (zero-MCP browser automation: availability check, one-off temp scripts, headless Chromium with `try/finally` cleanup) and **web-search** (read a URL as clean Markdown or search the web via Jina's reader/search endpoints, falling back to Playwright for blocked pages). The `mode:` frontmatter picks a skill's visibility: a **normal** skill (no mode) is advertised to the model, a **child** skill (add `parent: parent-name`) stays hidden until its parent is invoked or read, and a **manual** skill is never added to the model's context until you attach it yourself with `/<skill-name>`.

## Files and folders

Everything thinloop keeps lives under `%USERPROFILE%\.myharness`:

| Path | Purpose |
| --- | --- |
| `config.json` | Trust, projects and their visibility, hidden models per provider, drafts, archived chats, memory, MCP servers, custom commands, keep-awake mode |
| `auth.json` | Provider credentials (user-only ACL; never leaves the machine) |
| `sessions\<id>\` | `transcript.json` (full, editable history), `compacted-context.json` (optional model-only summary and recent messages), `meters.jsonl`, detached job folders |
| `skills\` | Global skills, including the bundled `windows-shell` and `web-search` starters |

Cold-start compaction shortens the context sent to the model, not the conversation you see. The full prompts, replies, and attachments stay in the transcript and conversation exports.

Delete the folder to reset everything.

## Context management and token efficiency

ThinLoop keeps the model's working context lean throughout a conversation, in two layers. Both only ever change what the model sees — the transcript stays verbatim, so `/undo`, exports and the conversation view are unaffected.

- **Steady-state pruning** — stale shell outputs outside the recent window can be replaced with compact stubs in the model context only. In the workbench this runs before a turn's first inference only when 1–4% of the subscription allowance remains and enough old output can be reclaimed. Tool-call arguments and the original transcript are preserved.
- **Cold-start compaction** — the workbench summarizes older history only when 1–4% of the subscription allowance remains. It skips compaction if any applicable allowance is exhausted and no longer precomputes summaries in the background. A context-length retry also respects the quota gate.
- **Measured token accounting** — compaction decisions use the provider-reported prompt size of the last accepted request as an anchor instead of a pure characters-divided-by-four estimate. The turn meter shows prompt cache hit ratio per turn.

## Uninstall

`thinloop uninstall` is the complete path: it lists everything it will delete, asks for confirmation (pass `--yes` to skip the prompt), then removes the Start Menu shortcut, `%USERPROFILE%\.myharness` and `%LOCALAPPDATA%\thinloop` (the on-demand Git Bash download). Close any running thinloop window first — Windows locks files in use, and a half-removed install is what leaves broken `thinloop` shims behind.

One step must be done by hand, because a running program cannot delete itself on Windows. After the command, from a fresh terminal:

```powershell
npm uninstall -g @wyattdave/thinloop
```

If `where thinloop` still finds a command afterwards, delete the `thinloop*` files in `%APPDATA%\npm`. If you installed the web UI as an Edge app, remove it under `edge://apps`.

## Development

```powershell
npm ci
npm test          # Windows with Git Bash installed
npm pack --dry-run
```

The `files` allowlist ships runtime code, UI assets and the starter skill only — no tests, no local sessions, no credentials.

## License

[MIT](LICENSE) © David Wyatt
