# Mattie user guide

Start with the [Showcase quickstart](../README.md) for a simulated run.

## Local workbench (Phase 4A)

1. Run `npm ci --strict-peer-deps` and `npm run bridge`. Open the desk with `npm run dev` or `npm run desktop:dev`. Choose **Local Bridge**. **Inbox**, **Ctrl+K**, or **Cmd+K** opens the workbench. The static showcase loads the drawer on demand.
2. In **Intake & Brain**, start with **Heuristic**. For a first local trial, set **Spec**, **Scaffold** and **Repair** to **mock** and save. **API** sends captured assignment text to the configured OpenAI-compatible endpoint and model using `MATTIE_PLANNER_API_KEY` from the daemon environment. **CLI** uses the selected local Claude Code or Codex session. Both modes fall back to local deadline and requirement extraction on failure. Dates without a timezone use the daemon's local time.
3. In **Inbox & Todos**, use **Quick Capture**, paste an assignment with a deadline and numbered requirements, and review the resulting Todo. Choose an existing project folder and the coursework workflow, then **Approve & Dispatch**. **Runs & Pipeline** shows node logs and repair attempts. Open `SPEC.md` in the project folder and press the orange desk key to release the specification gate. The built-in graph allows three repairs. **Abort** stops the current run and its child process.
4. To use real providers, choose installed headless CLIs in **Intake & Brain**. Dispatch runs in the approved directory with the CLI's configured account; model usage and generated project tests can have real effects. The mock spec writes a labelled `SPEC.md` only when that file is absent.

**LMS companion.** In Chrome or Edge, open the Extensions page, enable Developer mode, choose **Load unpacked**, and select `extensions/mattie-companion/`. Copy the intake token from **Intake & Brain** into the popup. Review the **Extraction Preview** and adjust the title or deadline before capture on SCNU Moodle, MyAberdeen, or another page. **Copy DOM Debug** copies a redacted structural snapshot for troubleshooting. Enable automatic capture in the popup to receive updates from supported LMS pages. The token authorizes intake only.

**Windows watcher.** Set app names or keywords under **Intake & Brain**, save, then run `npm run watch:windows`. For first-time consent run `npm run watch:windows -- --request-access`. Windows controls access under **Settings → Privacy & security → Notifications**. Windows PowerShell 5.1 and an eligible WinRT listener host are required. If Windows denies access, the watcher reports the reason and exits. The companion and Quick Capture remain available.

**Storage and pairing.** The daemon atomically saves `workbench.json` in `~/.mattie/`. Use `MATTIE_DATA_DIR` to select a different data directory. Copy the pairing token from **System → Intake & Brain**, or supply `MATTIE_INGEST_TOKEN` when launching the daemon. Captured pages, notifications and run logs are local files. After a daemon restart, interrupted runs are marked failed for review before another dispatch.

### Local diagnostics (Phase 4.5)

- `npm run mattie:doctor` checks Bridge, storage, CLI availability, planner readiness and extension pairing. On Windows it also reports WinRT notification access.
- `npm run watch:windows -- --doctor` checks notification access once. `npm run watch:windows -- --dry-run` displays new toasts and the result of the configured filters without ingesting them. Stop it with **Ctrl+C**.
- The Todo editor checks the target directory and selected workflow before dispatch. If an installed CLI lives outside `PATH`, point its `MATTIE_AGENT_CMD_*` override at the executable when starting the Bridge. For example, set `MATTIE_AGENT_CMD_CODEX` for Codex.

## Workflow Studio (Phase 4B)

Open **Ctrl+K** or **Cmd+K**, then **Studio**. Showcase mode opens an interactive sandbox with the coursework pipeline; edits stay in that Studio session. For persistent editing, start `npm run bridge` and select **Local Bridge** on the desk. **Open in Studio** from a Todo or run takes you to its local definition or run snapshot.

Choose **+ New** to start from a trigger, or **Duplicate** to adapt an existing workflow. Add nodes, drag their handles to connect them and edit the selected node in the inspector. Click the validation badge to locate an issue. **Tidy Layout** arranges the graph without changing its connections. **Save Workflow** publishes a valid draft to the local workbench and makes it available for Todo dispatch.

A valid graph has one trigger and a connected path to every node. Conditions use one of the three presets. Every cycle must consume a **Retry** output with a budget of **1–10**: cycling through **Exhausted** cannot replenish the budget. An unconnected success branch finishes the run; an unconnected failure or exhausted branch fails it. Select a run for its recorded graph, current node, retry counters and logs. The built-in workflow can be reset or duplicated. Active runs protect their workflow from deletion; deleting a custom workflow returns its pending todos to the built-in pipeline.

## Fleet

Choose **Fleet** in the workbench or press **Ctrl+I** (**Cmd+I** on macOS). On the web, open `/?view=fleet` to start without loading the 3D scene. Close the workbench to return to the desk.

**Try it offline.** Choose **Auto** in the sample plan. Under Claude Code, check **@codex** in the **Wait for** row. Choose **Run simulation**. Codex gets the first request. Once you approve it and the turn completes, Claude Code gets a separate request to test the change. To see independent work continue, add a third agent with a separate path and no prerequisites. The browser sandbox simulates changes and forgets its history on reload.

**Use a local project.** Start the Local Bridge, connect, and choose a workspace. In **Settings**, choose an existing directory, local execution and **Mode A**. Review Git safety before launching. For the default room, set its directory first. For a mock Bridge test use a disposable directory and set `MATTIE_COMMS_WORKSPACE_PROVIDER=mock`. The normal approval and Git preparation steps still apply. Real CLI providers may send project data to their services and incur usage charges.

Give the team a shared goal, then assign one to four distinct CLI members a task and one to eight project-relative files or folders each. Put one path on each line. Use **Move up** to change the order in Auto or Sequential mode. Review the proposed scopes before requesting approval.

| Schedule | What happens |
| --- | --- |
| Parallel | All assignments can start together. Matching or nested paths block dispatch. |
| Auto | A turn starts after all selected prerequisites and earlier turns with overlapping paths succeed. Failed, declined or skipped prerequisites block dependents. Independent turns can continue. |
| Sequential | Each turn waits for its predecessor. The first unsuccessful turn stops the queue. |

**Set dependencies.** In Auto, select one or more earlier assignments under **Wait for**. Only earlier assignments are eligible, so a plan cannot contain a cycle. A checked, locked **shared path** means the planner detected an overlap. It compares path segments case-insensitively, including parent folders, without resolving aliases. Reassigning a turn keeps its links. To move a turn ahead of a selected prerequisite, clear that selection first. Switching out of Auto asks before clearing manual links. If the Local Bridge predates manual dependencies, update and reconnect it before dispatching a linked plan.

**Follow a run.** Choose a row in **Run queue** to locate its turn. This leaves approvals untouched. A waiting turn lists the prerequisites still outstanding. A blocked turn names the upstream agent that failed or stopped. If another workspace needs input, **Review pending** jumps to its plan. **Stop run** cancels remaining work and leaves existing edits intact. After a partial run, **Draft unfinished turns** keeps links between the remaining tasks and drops completed prerequisites. Inspect the checkout before retrying.

Agents share a checkout. Paths guide the CLI and do not sandbox it. A successful turn only tells Fleet that execution completed. Check the actual output and tests separately.

**Change review** compares the workspace before the first approved turn and after the batch. An assignment label identifies the planned scope. A parallel agent, external editor or background tool could have made the edit. **Outside plan** flags observed paths outside every assignment. Git previews can include pre-existing changes and are redacted and size-limited. Mattie records metadata for untracked files and non-Git workspaces without copying their text. Ignored files, private paths, metadata-preserving edits and changes past capture limits may be absent. Verify the checkout before accepting changes.

**Mark reviewed** and notes refer to the recorded preview. They do not stage, merge or approve code. The Bridge saves them in the room history. Add a note and choose **Draft follow-up** to prepare a single-file task for separate approval. **Recent plans** uses the latest 200 messages in the selected room. Use **Open chat** for the conversation or **Review in Fleet** on the plan message to return. A stale review update is rejected. Reopen the file before retrying.

## Comms (Phase 5)

Open **Comms** with **Ctrl+J** or **Cmd+J**. In Showcase Mode the interactive sandbox includes direct chats, group rooms and simulated approvals. With **Local Bridge** selected, chat history and room settings persist separately in `~/.mattie/comms.json` (or `MATTIE_DATA_DIR`).

- **Mode A** is the default. Direct chats route to their named agent. In a group, use `@codex`, `@claude` or `@all` to address room members. Use **Reply** to keep context or **Ask @…** to relay a completed answer to another member.
- **Mode B** lets Mattie Lead coordinate a group turn and optionally request a single peer review within the configured **Max Turns** budget (1–8). **Room Settings** selects the API, Claude CLI, Codex CLI or local heuristic. Discussion turns use the API endpoint and model configured under **Intake & Brain**, with an offline fallback. **Stop / Intervene** cancels an active turn.
- **Workspace** rooms run local CLIs in the selected project directory. Approve a launch or a connected provider-hook request in chat or on the orange desk key. Agents explicitly mentioned together share the checkout, and diff cards report the changes observed there. Git safety can create a `mattie/*` branch on a clean `main` or `master`. A dirty primary branch stays in place and, with primary-branch protection enabled, dispatch waits for a safe branch. The workspace brief prohibits primary-branch commits, pushes and secret-file access. Push blocking also disables Git transports in the launched process. Each installed CLI retains its own tool and filesystem permissions.
- **Create Todo** saves a chat takeaway for review in **Inbox & Todos**, with the workspace path filled in when available. For a local dry run, start the bridge with `MATTIE_COMMS_WORKSPACE_PROVIDER=mock`.

## Jarvis Autopilot (Phase 6A)

Start the bridge and select **Local Bridge → System**. The **Memory** tab edits local `profile.md`, `courses.json`, `rules.md` and `decisions.md`. You can also edit them in the data directory’s `memory/` folder. Register a course by code, name and existing workspace root, or set a default workspace in **Intake & Brain**. The default deadline brief draws from the captured requirements and relevant local memory.

- **Autopilot** contains three disabled schedules on a fresh install. Set a cron expression in the bridge host’s local time, an interval or a watched folder, and enable the schedule. **Run Now** runs once. The deadline guardian records each Todo’s 72 h, 24 h and 3 h stages. At 24 h it links a new assignment folder containing `SPEC.md` to the Todo and reports to Inbox and **Mattie Lead**. Existing specifications require the orange key before replacement.
- **Daily Ops** adds GitHub sync, read-only email digest, approval-gated email send, move-only file archive and change-only web patrol. Duplicate **Daily Briefing Pipeline** to customize the graph, or set node overrides in a schedule’s config. For example, set `patrol.urls` for the built-in briefing and `urls` for a standalone web patrol. For **Downloads tidy**, set `sourceDir` or a watched folder and add a rule such as `archive: pdf => CS101` in **Memory → Rules**. Preview the moves and use the journal to undo the latest batch. Archive collisions get a numbered filename.
- **Secrets Vault** stores credentials in the bridge environment or `secrets.local.json` under the same data directory. The System form shows readiness and masked token hints. Common overrides include `MATTIE_PLANNER_API_KEY`, `MATTIE_GITHUB_TOKEN`, `MATTIE_IMAP_HOST`, `MATTIE_IMAP_USER`, `MATTIE_IMAP_PASS`, and corresponding `MATTIE_SMTP_*` values.
- **InstaBox** is optional. Configure an existing box and CLI in **System → InstaBox** or set `MATTIE_INSTABOX_BOX_ID`, `MATTIE_INSTABOX_CMD` and `MATTIE_INSTABOX_TOKEN` in the bridge environment. Select **InstaBox** for a workflow agent, browser patrol or workspace room. Real agent runs sync eligible committed files from a Git workspace, may take an optional root-only snapshot, and present the returned patch for orange-key approval before touching the local tree. Provider credentials come from the guest’s scoped InstaBox Secrets. **Mock** mode exercises the lifecycle locally.

`npm run mattie:doctor` reports local memory, schedule, vault and CLI readiness. The bridge’s built-in jobs enforce the policy directly. Install the supported connector hooks below to bring native provider tool approvals onto the desk.

## Living desk and voice (Phase 7)

- Choose **Live** in the lighting menu to follow the sun at the studio’s coordinates. The weather key previews **Clear**, **Overcast**, or **Rain** immediately. **Auto** restores the configured atmosphere. Live weather uses Open-Meteo through the local bridge and refreshes every 15 minutes. The static showcase computes sunlight locally and offers the same weather previews. Rain softens the window light, and the lamp follows the atmosphere until you toggle it yourself.
- Press **Alt+Space** or use the mic key beside the audio control. The shortcut works globally in the desktop app and within the browser tab in Showcase. The showcase has three interactive sample prompts. A connected local bridge accepts real voice commands and keeps their replies in Comms. Requests to send mail, delete or overwrite files, or push code require the orange desk key.
- **System → Intake & Brain → Voice & Atmosphere** sets the location, optional quiet rain audio, shortcut, recognition and speech engines, and announcements. **Detect location** prompts for permission only when selected. Set optional STT and TTS keys in the Local Secrets Vault. Quiet Hours default to **23:00–07:30** and suppress proactive speech. Voice replies to direct questions follow the selected speech engine and the audio mute control.
- The OLED prioritizes **HOLD**, **VOICE**, active agent work, a deadline countdown, **PATROL**, and the idle cat in that order. Try **Run Demo** in Showcase to see patrol and countdown after the agent run.

## At the desk

### Blender props (Phase 8.3)

The showcase loads all five precision GLBs. The lamp, flip clock, and full L-shaped plaster wall share the terminal and Deck’s warm anodized silver finish on their metal parts. The idle, unselected Deck light pipes have a smoked acrylic finish. Choose **Procedural** in the Inspector menu or open with `?assets=procedural` for a same-scene comparison. See the [Blender asset contract](blender-asset-contract.md) and [build instructions](../blender/README.md) for geometry, named interactive parts, and baked AO. Run `npm run assets:validate` to check the manifest and every enabled model.

### Visual Workflow Studio (Phase 4B)

Press **Ctrl+K** (**Cmd+K** on macOS), then **Studio**. The desk stays visible around the canvas. In Showcase mode, visitors can drag and connect nodes, inspect branches, and validate a temporary graph. Select **Local Bridge** on the desk to persist workflows.

To create a workflow, choose **+ New** or **Duplicate**, give it a name in the inspector, and add nodes. Drag an output handle to another node’s input. A condition exposes **True / False**, and a loop guard exposes **Retry / Exhausted**. **Tidy Layout** arranges the graph. Select a validation issue to locate it, then use **Save Workflow**. The saved workflow becomes available in the Todo workflow selector. **Reset Built-in** restores the coursework template; deleting a custom workflow returns its pending todos to that template.

Every node must be reachable from the single trigger. Each cycle must consume a bounded **Retry** branch (1–10 retries); a cycle that can bypass that branch is rejected. Condition expressions are selected from three presets. Working sub-paths must resolve inside the approved workspace. The daemon checks these rules again before dispatch.

Use **Open in Studio** on a run to see its recorded graph, current edge, completed steps, retry counter and per-node logs. Runs retain their original definition when the editable workflow changes.

Press **Space** or click **Run Demo** to start the four simulated agents. Open a slot to follow its event log and unified diff. When the refactor agent requests approval for the SQL migration, press the orange **Approve** key on the deck or click **Approve** in its inspector. **Pause** holds or resumes the selected agent. **Abort** cancels its task. Press **Space** again to stop the session.

Drag the studio to orbit. Click the OLED to inspect the selected slot and its activity log. Click the deck chassis for a closer view. Press **Esc** or click empty space to return. Select a slot using its light pipe, or double-click or right-click the rotary knob to cycle slots.

Drag the knob to scrub the sun or tap it to cycle lighting presets. Click the lamp shade to toggle its light. Use **1–4** to select a slot, **L** to cycle lighting, **I** to cycle material views, and **M** to mute or unmute. Press **?** to open the architecture note and shortcut legend.

## Architecture

```text
Adapters -> Desk State Bus -> 3D Renderer
                 |                |
                 +---- HUD        +---- physical controls
                 ^                          |
                 +----- normalized commands-+
```

- `src/core/` defines normalized slot events, console state, and adapter commands.
- `src/core/adapters/` owns source selection, WebSocket reconnects, snapshot handling, the demo director, and T3 protocol mapping.
- `bridge/` exposes the loopback HTTP hook and WebSocket desk connection.
- `src/platform/desktop.ts` and `src-tauri/` own the native window, tray and notifications.
- `src/scene/` owns the camera, stage, lighting, materials, shaders, OLED, and five replaceable props.
- `src/audio/` synthesizes on-device hardware sounds using Web Audio.
- `src/ui/` renders lighting, inspection, session controls, and focused terminal details.

## Daily desk

- **Inbox → Today’s plan** generates a draft around your active Todos and calendar. Import an `.ics` file there or edit `timetable.json` in **System → Memory**. Confirm the draft when you want overdue high-priority blocks to prompt you. Profile settings control the working window, time zone and preferred deep-work hours.
- **System → Knowledge** indexes local Markdown and text PDFs and keeps section or page citations. Use **Reindex now** after changing notes, or let the running bridge check for changes every 15 minutes. Image-only PDF pages require OCR before they can be searched.
- **Focus** beside the microphone controls the Pomodoro timer and four synthesized audio layers. Showcase can run the timer on its own. The Local Bridge keeps linked sessions and completed rounds for weekly reports.
- **System → Review** writes a new Markdown file to the configured directory and offers memory proposals for explicit acceptance or dismissal. Enable the Sunday 21:00 **Weekly review** or the 08:00 **Morning briefing** in **System → Autopilot**. The morning job includes today’s plan.

## WeChat ClawBot

In **Local Bridge → System → Intake & Brain**, select **Connect WeChat ClawBot** and scan the pairing code in WeChat. The iLink response must identify the paired owner before Mattie enables the channel. Configure reminder categories in the card. The Comms sidebar shows the connection status, and WeChat turns appear in **Mattie Lead**.

- Send `status`, `today`, or `ddl` for a short update. Send `start focus 25`, `pause focus`, `resume focus`, or `stop focus` to control the desk timer, or ask a question about indexed notes.
- A pending Tier 1 request includes a single-use confirmation code. Reply `APPROVE XXXX` or `ABORT XXXX` while the request is still open. The code lasts at most five minutes. After three wrong attempts, use the desk controls. A free-text request opens a review; executable operations use their existing workflow.
- If the conversation token expires, send any new message in WeChat to renew. Mattie shows a desktop renewal notice and keeps up to ten missed summaries for the next reply. Pairing credentials and the conversation token stay in the local Vault.

Mattie uses the Tencent iLink self-pairing flow. If WeChat asks for an additional phone PIN, the pairing card stops and explains that additional confirmation is required. [Tencent iLink protocol](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)

## Desktop app

Install Node.js 24 and the Tauri prerequisites for your OS, including Rust and Cargo. Windows uses WebView2 and the MSVC toolchain, macOS uses Xcode Command Line Tools, and Linux uses WebKitGTK 4.1 and the desktop build libraries. [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/)

```sh
npm ci --strict-peer-deps
npm run desktop:dev
# Build the production app and platform bundles
npm run desktop:build
```

Desktop starts the local Bridge using Node.js 24 from your PATH when its loopback port is free, and can connect to an already running Bridge. Closing the window hides it to the tray by default. Use **Open Mattie** or **Alt+Space** to restore it, and **Quit Mattie** to exit and shut down the managed Bridge. Configure **Close to Tray** and **OS Notifications** in **Connection & mode**. **W** switches between the 1120 × 720 desk and a 440 × 320 widget. **T** toggles Always on Top. Mattie remembers your desktop preferences and selected source. T3 bearer tokens stay in memory for the current visit.

## Connecting Your 5 Agents

Use Node.js 20+ for the connectors. Start `npm run bridge`, open Mattie, and select **Local Bridge**. The default endpoint is `ws://127.0.0.1:4190/ws`.

```sh
npm run connect:check
npm run connect:print
npm run connect:install -- claude --dry-run
npm run connect:install -- claude --policy risky
```

Repeat the install command with `codex`, `antigravity`, or `zcode`. It merges the Mattie hooks into the existing configuration, creates a timestamped `.mattie.bak` before changing an existing file, and skips an identical install. Restart or reload the host. For Codex, check the reported `[features].hooks` setting and review the commands in `/hooks` if your version asks for trust. Use `node connectors/mattie-connect.mjs --print codex` to print one host's configuration. Re-run the installer if you move the checkout.

For **DeepSeek Harness**, generate the local Cordis overlay with `node connectors/mattie-connect.mjs --print dsh > mattie.dsh.json`. Pass `--patch ./mattie.dsh.json` to a compatible installed profile. It reports activity by default. Set `approvals` to `true` in the overlay to route native approval prompts to the desk. [Plugin configuration and simulator](../connectors/dsh-plugin-mattie/README.md)

| Gate policy | When the desk asks |
| --- | --- |
| `permission-only` | Native permission requests |
| `risky` (default) | Native permission requests and high-impact pre-tool operations, including Git commits and pushes, migrations, and protected-file changes |
| `all` | Every supported pre-tool and permission request |

The hook accepts `--agent`, `--event`, `--mode` (`status` or `gate`), `--policy`, and `--bridge-url`. Use `MATTIE_GATE_TOOLS` for additional gated tool names, `MATTIE_APPROVAL_POLICY` as the default policy for custom hooks, and `MATTIE_BRIDGE_URL` for a different HTTP endpoint. If the bridge is unavailable, the connector returns silently and the host continues its normal permission flow. The connection budget is 350 ms. An interactive request defaults to 120 seconds, configurable with `MATTIE_APPROVAL_TIMEOUT_MS` up to 600000 ms. The Windows launchers for Codex and Antigravity resolve `node` from the host's `PATH`.

### Four slots, five sessions

Send a stable `sessionId` (or `id`) and `provider` to either bridge endpoint. Sessions reuse their lease. The bridge takes the first empty slot, then the least recently seen idle or completed slot. When all four are busy, a new session waits in FIFO order and the HUD displays `+N queued`. A session that finishes in the queue leaves it. The bridge promotes the next waiting session as soon as a slot is free. An explicit `slotIndex` still addresses slots 0–3.

An automatic event accepted into the queue returns HTTP 202 with `queued: true` and `slotIndex: null`. A queued approval waits for its own decision or deadline. `GET /health` and WebSocket snapshots expose `queuedCount` and `activeProviders`. The queue holds up to 64 sessions. Inactive leases expire after `MATTIE_IDLE_RELEASE_MS` (90000 by default). Outstanding approvals use their own deadline.

## Connect a local CLI agent

Start the loopback bridge in one terminal. Open Mattie, choose **Local Bridge** and leave the endpoint at `ws://127.0.0.1:4190/ws`. In another terminal, run the two-agent demonstration.

```sh
npm run bridge
# In a second terminal
npm run bridge:demo
```

Each simulated CLI agent posts its own activity and waits on an HTTP approval request. Select the corresponding slot, then click the physical orange **Approve** key or the inspector's **Approve** button. The physical **Abort** key rejects that slot's pending request. Reconnecting the desk restores the current slots, logs and pending approvals.

### Hook example

A CLI wrapper can post progress and use the decision to gate its next command. This shell example uses `curl` and `jq`. Keep the same agent ID for the lifetime of the task. Slot indices are 0–3, and progress is a fraction from 0 to 1.

```sh
bridge=http://127.0.0.1:4190
curl -fsS "$bridge/api/event" -H 'Content-Type: application/json' -d '{
  "slotIndex":0,"id":"typecheck","name":"Typecheck","provider":"Shell",
  "status":"CODING","taskLabel":"Narrow event types","progress":0.5,
  "log":"Prepared the type change.",
  "diff":{"path":"src/events.ts","lines":["@@ -1 +1 @@","-type ID = any","+type ID = string"]}
}' || exit 1

decision=$(curl -fsS --max-time 125 "$bridge/api/approval/request" \
  -H 'Content-Type: application/json' -d '{
    "slotIndex":0,"id":"typecheck","name":"Typecheck","provider":"Shell",
    "command":"npm run typecheck","summary":"Check the updated event types?","timeoutMs":120000
  }' | jq -er '.decision') || exit 1
[ "$decision" = approve ] || exit 1
npm run typecheck
```

The approval endpoint returns `{ "decision": "approve" | "abort" | "timeout", "approvalId": "…" }`. It defaults to two minutes and accepts up to ten. The calling hook owns command execution. For work already running, integrate the bridge's WebSocket slot updates in the CLI to honor pause or abort, as the demo does. `GET /health` reports client and active-slot counts.

Set `MATTIE_BRIDGE_PORT` to change the port for both bridge scripts, then update the endpoint in Mattie. Desktop and local Vite origins on ports 5173 and 4173 work by default. To connect from a hosted showcase, start the bridge with its exact trusted origin, for example `MATTIE_BRIDGE_ORIGINS=https://your-site.pages.dev npm run bridge`. The browser may also request local-network access.

## Connect T3 Serve

Mattie's T3 adapter targets the v0.1.13 orchestration protocol. Start T3 on the machine hosting your agents, then issue a bearer session token for the same server. [T3 Code v0.1.13](https://github.com/pingdotgg/t3code/tree/v0.1.13)

```sh
t3 serve --host 127.0.0.1 --port 3773
# In a second terminal using the same T3 data directory
t3 auth session issue --scope orchestration:read --scope orchestration:operate --token-only
```

Choose **T3 Serve**, enter `ws://127.0.0.1:3773` and paste the token into **Access token**. Click **Reconnect**. Mattie exchanges the bearer for a short-lived WebSocket ticket and subscribes to the shell and its active thread streams. The desk has four slots. When more than four sessions are active, **All Sessions** lists the full inventory. Use `wss://` for a TLS endpoint. A server requiring authentication needs a valid session token.

**Approve** accepts the selected pending request. **Abort** declines a pending request or interrupts its current run. **Adjust** declines the request and sends your guidance to that T3 thread after T3 acknowledges the decline. Mattie reports when guidance delivery cannot be confirmed. **Pause** interrupts the current run and holds queued work. Press it again to let T3 start the queued work.

Open the session's Terminal inspector to see **Command output** as it arrives. Mattie keeps the latest monitored command's output tail, indicates when older text was truncated, and shows the exit code when T3 reports one.

## Verify a change

```sh
npm test
npm run typecheck
npm run build
cargo check --manifest-path src-tauri/Cargo.toml
```

## Deploy the web showcase

The showcase builds with Node.js 24. The production build serves static files, including the 3D client and its models.

| Host | Project settings |
| --- | --- |
| Vercel | Import the repository, select **Vite**, set the build command to `npm run build`, and use `dist` as the output directory. |
| Cloudflare Pages | Create a Pages project from the repository, select **React (Vite)**, set the build command to `npm run build`, and use `dist` as the build output directory. |

Use the repository root as the build root and the branch containing the showcase as the production branch. For a custom domain, set `SITE_URL` to its full HTTPS origin before building. The social metadata otherwise uses the deployment URL supplied by Vercel or Cloudflare Pages. To deploy an existing build with Pages Direct Upload, build with `SITE_URL` set and upload the contents of `dist/`.
