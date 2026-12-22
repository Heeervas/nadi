# Nadi

Nadi is a phone-first hub of AI bots on one server, built on Pi Durable (originally forked from Noid / Pi Pocket, MIT). These are the words we use in code comments, docs, briefs, reviews and chat. "(to come)" marks a term for work that is planned but not built.

## Language

### People and bots

**Owner**:
The one person who runs this Nadi server, with every right on it.
_Avoid_: user, admin

**Guest**:
Someone the owner invited to one session; they see only that session.
_Avoid_: viewer, member

**Bot**:
A named agent with its own instructions, model, tools and skills, which can have many sessions. In code it is often a "profile" (`profileId`).
_Avoid_: profile (in prose), agent (alone), assistant

**Nadi**:
The harness and web app itself, not a bot. The source lives under `src/server/nadi/` and the systemd user unit example is `nadi.service`. Existing installation names are not product names. A fresh install uses `~/.nadi`; the unconfigured launcher can still open an existing `~/.noid` store without moving it.
_Avoid_: Pi Pocket

**Om**:
The default name of the main bot and the owner's front door. The main bot is made on first open and cannot be retired. Existing installs keep their stored name until it is changed in settings or the agent file.
_Avoid_: Main (in prose), overseer, primary bot

**Agent file**:
The Markdown file that defines a bot: frontmatter (model, tools, skills, delegates…) and its instructions as the body.
_Avoid_: profile file, bot file, `work.md` as a generic name

**Instructions**:
A bot's own text, the body of its agent file, sent after the base prompt.
_Avoid_: system prompt, persona

**Base prompt**:
The guidelines every session gets from Nadi itself, before a bot's instructions (`src/server/extensions/prompt.ts`).
_Avoid_: system prompt, default prompt

**Subagent**:
A short-lived helper that a session starts for one job inside its own run. Its report comes back to that session. `team`'s quick mode starts one (the older `subagent` tool is retired; a stored grant of it now grants `team`).
_Avoid_: worker, child bot

### Sessions

**Session**:
One conversation with a bot, kept durably by Pi Durable.
_Avoid_: chat, thread, conversation (except in code)

**Original session**:
The session a bot was created with. Bot messages sent by bot name still go to it, not to the latest fresh session. A routine has a session of its own; a model routine may start a **run chat** per run, hidden from Sessions. Group turns run in a private conversation per group and bot.
_Avoid_: anchor (except in code), primary, main chat

**Fresh session**:
A separate session started for a bot with its current settings. It starts with no messages from the original session and does not replace it. Verified private owner sessions and owner forks follow the bot's live tool list, while keeping per-session Codemode exposure.
_Avoid_: new chat, child, copy

**Fork**:
A copy of a session up to one message that then goes on separately.
_Avoid_: branch, clone

**Session history**:
A bot reading its own other sessions, read-only, in a message the owner wrote in its own session (`session_read` list, page, head_tail, or `scope: "history"`). Om reads every bot's. **Other Pi sessions** widens it to Pi sessions the bot did not start.
_Avoid_: cross-chat memory, transcript access

**Linked session**:
A session started from another session, by `team` (session mode) or the main bot's `session_start`, which reports back to it.
_Avoid_: child session, sub-session

**Session title**:
A session's name. If a title model is selected, Nadi tries to give it a 4–9 word title after the first complete answer if it still has a temporary name. `🟢`/`🟠`/`🔴` mark effort, not progress; a fresh delegated session starts its automatic title with `🤖` instead.
_Avoid_: thread name, label

**Compaction**:
Pi Durable summarising old history so a session can go on indefinitely.
_Avoid_: truncation, memory

**Archive**:
Hide a session from the lists without deleting it or retiring the bot.
_Avoid_: delete, close

**Retire**:
Stop new sessions, incoming bot messages, group rounds and new delegations for a bot. Its sessions and routines stay.
_Avoid_: archive (for bots), disable, delete

**Restore**:
Undo a retire.
_Avoid_: unarchive (for bots), revive

### Work between bots

**Orchestration tools**:
The two tools a bot uses to hand out work, sharing the verbs `start`, `send`, `ask`, `reply`, `list`, `status`, `stop` and `read`. `team` runs workers in the caller's own folder and permissions (quick subagents or linked sessions, plus `accept` for worktrees). `bot_delegate` works with the owner's other bots: delegations, bot messages, and listing bots and their chats. Bot mail grants `bot_delegate`; the delegates list unlocks `start`, `status`, `read`, `stop` and listing bots and chats. With mail but no delegates, a bot inside live delegated work may only `list` live peers, `send` or `ask` a `peer`, and `reply`. `bot_intercom`, `bots` and `bot_sessions` are retired. `subagent` is retired too: `team` runs quick workers. `session_start` and `session_send` belong to the main bot and bot-less owner sessions; Session tools give other bots the rest (`sessions`, `session_read`, ...), however granted.
_Avoid_: four surfaces, intercom tool (in prose)

**Delegation**:
A piece of work one bot sends to a fresh or existing session of another bot. Its final answer goes back only to the direct parent session as a requested result. Delegations can run in parallel and nest up to three hops.
_Avoid_: encargo, tracked request, hand-off, assignment, task

**Fan-out**:
Starting several parallel delegations from one bot at the same time — across different bots or multiple fresh sessions of the same bot (e.g. several `builder` or `ssr_synthetic_consumer` instances with different briefs) — and collecting their requested results in the parent session.
_Avoid_: swarm (in prose unless referring to a distinct UI), batch job, broadcast

**Delegates**:
`delegates:` in an agent file names the bots it may delegate to, or says `all`. It is separate from tool groups. The main bot may delegate to every bot.
_Avoid_: delegate_to, route, allowed targets

**Requested result**:
The delegated bot's final answer, placed in the direct parent's session. It can start one automatic turn there, instead of waking every ancestor.
_Avoid_: report, reply, callback

**Automatic turn**:
A turn started by anything other than the owner's message: a requested result, a routine, a bot message, a group round.
_Avoid_: wake, background turn, result turn

**Automatic delegation limit**:
A bot can start up to 20 delegations in automatic turns until the owner messages that bot in any of its sessions. This is a limit, not an approval.
_Avoid_: hand-off cap, budget

**Bot message**:
A one-off message one bot sends to another bot's session, with no result tracked: `bot_delegate` `send`, `ask` or `reply` (formerly `bot_intercom`). Sending by bot name needs the separate direct intercom permission and reaches only the bots in Can delegate to, plus the main bot.
_Avoid_: mail, correo, botmail, DM

**Group**:
A named set of bots that take turns on one topic, round by round, each backed by its own isolated private `(group, bot)` session.
_Avoid_: team, channel, room

**Group round**:
One pass in which every bot in a group answers once.
_Avoid_: turn (for groups), cycle

**Group mention**:
An explicit `@bot` recipient entity picked from autocomplete inside a Group, stored as a structured `botId` entity so literal `@text` never blocks Send, with a soft non-blocking hint on near-matches.
_Avoid_: tag, ping

**Group delegation**:
(To come.) A tracked Delegation or Subagent started from a Group that runs in its own isolated room-scoped context and posts an inline server-sourced receipt (`Queued`, `Running`, `Returned`, `Held`) back into the Group without merging private history. Distinct from a Group mention.
_Avoid_: group task, sub-room

**Turn origin**:
(To come.) The server-verified provenance of the current turn — `direct-owner`, `owner-delegated`, `owner-group`, `routine`, or `external-or-guest` — derived from live session and receipt records, never from model text.
_Avoid_: owner flag, trust level (alone)

**Owner-delegated turn**:
(To come.) A turn in a private bot session triggered by a verified Delegation chain rooted in an owner private message (up to three hops; never routines, webhooks, groups or guests). Keeps ordinary bot capabilities and bounded delegated actions working without repeating the request directly.
_Avoid_: indirect owner, trusted wake

**Host launch chip**:
(To come.) An owner-origin one-tap card proposed by a bot in a Group (or owner-delegated turn) to start a privileged Host agent such as Antigravity with exact visible task, folder and mode. Manual one-tap by default; optionally configurable to autonomous mode behind enforceable count and spend limits.
_Avoid_: approval card (it is a scoped launch action, not generic approval machinery)

**Routine**:
A scheduled or webhook-triggered job. A **Guarded routine** runs a code check first (zero AI) and wakes a bot only when needed (code name: `program routine`). A **No-AI routine** runs only a script and delivers its output with zero AI spend (repeating or once).
_Avoid_: schedule (in prose), cron, job, reminder, program routine, script-only routine

### Proactivity, Radar and goals

**Background pulse**:
An automatic background turn where a bot reviews its area without the owner messaging it. If nothing needs attention, it finishes **Quiet** (`routine_quiet`) with zero notification or unread badge.
_Avoid_: heartbeat, quiet settlement, silent wake

**Change detector**:
Comparing a watched list only against what was last **sent** to the owner (separately from what was last **seen**), so nothing repeats and nothing held back overnight is lost.
_Avoid_: watch diff, `lastObserved` / `lastPosted` in prose

**Proactivity (Off / Low / Medium / High)**:
Per-bot proactivity level: `Off` (the default; code: no `pulse`), or `Low`, `Medium`, `High` (code: `pulse: true` with the stored `cautious` / `balanced` / `autonomous`; read only through `botProactivityLevel`). **Proactivity model** (Settings → Task models, code `proactivityModel`) runs the background pulses.
_Avoid_: Trust level (for proactivity)

**Noise filter**:
Global guard on unasked proactive alerts only (never direct chats): **Daily limit** (max proactive pushes per day), **Do not disturb** (quiet window), and **Daily summary** (at its time the main bot writes one message in its own chat about what the bots produced that day: results that waited for it and pulses that spoke or published a Radar card; a day with nothing produced has none; no push of its own).
_Avoid_: attention budget, quiet hours, evening digest

**Radar**:
The home board where proactive items land: **Inbox** (decisions and alerts to review) and **Pinned** (live dashboards and working panels), with declarative cards and interactive HTML widgets.
_Avoid_: Home feed, Reference tab (in prose)

**Shelf**:
The per-session side panel grouping `Cards`, `Artifacts`, `Pins` and `Notes`.
_Avoid_: Session Shelf, chat drawer, side drawer

**Safe actions**:
Owner-approved actions a routine may run, backed by an **action log** so restarts or repeated webhooks never run the same action twice.
_Avoid_: program actions with durable receipts

**Wait for condition**:
(To come.) Waiting in the background for a URL, file or process condition at zero AI cost, then continuing automatically when it fires.
_Avoid_: `wait_until` (in prose)

**Missions**, **Goal** and **Check loop**:
**Missions** (to come, Devin Outcomes style): a long-term measurable objective with an approved budget where bots run progressive sessions and report progress. **Goal** (to come, `/goal` or internal `set_goal`): a task-level objective a bot sets or tracks inside its work. **Check loop** (live `/until`): the current single-chat command check that retries up to 5 times.
_Avoid_: mixing `/until` with Missions or Goals

### Where bots work

**Host**:
The machine where the Nadi server runs.
_Avoid_: local, server (for the machine)

**Host bot**:
A bot that works in a folder of the host.
_Avoid_: local bot

**Computer**:
The one shared Docker container where computer bots work.
_Avoid_: container, sandbox, Docker (in prose), VM

**Move (a bot)**:
Switch an ordinary bot between Host and the Computer from Edit bot → Manage. Its original and fresh sessions keep their IDs and history and point to the isolated root on the destination side (`~/Nadi/bots/<bot>` on Host or `/nadi/bots/<bot>` on the Computer), copying regular non-secret files without overwriting existing files or deleting originals.
_Avoid_: migrate, transfer, relocate

**Computer bot**:
A bot that works inside the Computer. Its workspace can be backed by the Host, but its tools still run in the Computer.
_Avoid_: Docker bot, sandboxed bot

**Bot folder**:
The starting folder for a bot’s original session. Existing chats keep this folder when the bot gets a new workspace.
_Avoid_: cwd, working directory

**Workspace**:
The working folder for fresh sessions, delegations and named subagents. A Host bot defaults to `~/Nadi/bots/<bot>` and can select an existing Host directory outside `~/Nadi/computer/`. A Computer bot defaults to `/nadi/bots/<bot>`, backed by `~/Nadi/computer/bots/<bot>` on the Host when the managed `/nadi` bind is active. `nadiFolder` can pick another directory inside that root. Without the managed bind, new work uses `/home/nadi/bots/<bot>` in the Computer volume. Existing sessions keep their folders. The first use of a mounted workspace copies legacy volume files without overwriting or removing the originals.
_Avoid_: project, home

**Bind**:
A host folder made visible inside the computer, read-only or read-write.
_Avoid_: mount, volume, share

**Recreate**:
Rebuild the computer's container from its image, keeping its data and binds.
_Avoid_: reset, reinstall

### What a bot can use

**Tool list**:
The tools a bot may call, from its agent file or Edit bot.
_Avoid_: permissions, grants

**Tool group**:
A named set of local tools the owner can manage and installed extensions can contribute to. `toolGroups:` adds members to `tools:`; `excludeTools:` removes names from both. A fresh session keeps the resolved names until its selection is explicitly changed. Tool groups don't grant delegation recipients.
_Avoid_: permission bundle, delegate list

**Tool template**:
A named base tool policy (local tools, MCP grants and the five system flags) in `~/.agents/nadi/tool-templates.yaml`. It applies once: on the template's Save, to the bots checked in its confirmation (**Changes only**: that edit's delta, keeping each bot's extras; **Replace tools**: the bot's tool fields become the template), or through Edit bot → **Apply template…**. The bot's namespaced `template` is a display tag only. A **legacy follower** (`templateMode: follow` from older versions) keeps its resolved access until its owner detaches it.
_Avoid_: role, profile, preset

**Capability check**:
(To come.) The single server evaluation (`decideCapability`) of whether a bot can run a tool or operation in the current session and Turn origin, shared across tool exposure, read-only bot lookup (`tool_search`), owner room inspection and execution-time enforcement.
_Avoid_: permission matrix, tool simulator

**Camofox**:
An optional stealth browser backend (Host extension `camofox.ts` and Computer image) behind the `browser` tool and MCP browser tools — not a separate tool named `camofox`.
_Avoid_: camofox tool

**MCP connector ladder**:
The three-tier scaling rule for exposing personal services and local Host CLIs across Host and Computer via an MCP hub without granting general `bash`: (1) an audited, pinned community MCP server with a read-only tool allowlist (e.g. Raindrop), (2) one generic OpenAPI-to-MCP gateway for REST APIs, and (3) one generic declarative YAML-to-MCP `execFile` (`shell=false`) runner for CLI-only Host tools.
_Avoid_: bespoke MCP per tool, CLI wrapper plugin

**Shared key**:
A top-level agent-file key other harnesses also read: `tools`, `excludeTools`, `mcp`, `skills`, `model`, `thinking`. Nadi reads `nadi.X` first, then `noid.X`, then the top-level key. A namespaced value or `null` is final unless it is a link. Nadi never changes a shared key unless it is linked.
_Avoid_: legacy key, top-level override

**Linked key**:
`nadi.X: "@X"` in an agent file (or `noid.X` for legacy files): Nadi deliberately uses the shared key `X`, and a Save writes the shared copy. Links are hand edits; clearing a linked key from Nadi is refused.
_Avoid_: shared mode, follow file

**Profile defaults**:
The editable view in Edit bot → Tools for the choices fresh sessions start with.
_Avoid_: current session tools

**This chat**:
The read-only view in Edit bot → Tools of the selected session's tool exposure, which can differ from Profile defaults.
_Avoid_: profile defaults

**Delegation readiness**:
The Tools check for configured `delegates:`, Bot mail and whether `bot_delegate` is callable in this session. It shows prerequisites, not a finished delegation.
_Avoid_: delegation grant, delegation result

**Bot capabilities**:
The tools only bots get: session tools, session search, bot settings and Desktop.
_Avoid_: bot-only tools, extensions

**Skill**:
A folder with a `SKILL.md` that teaches a bot a procedure, loaded on demand.
_Avoid_: plugin, prompt, command

**Skill folder**:
An extra host folder of skills, beside Pi's own places. **Global** ones (Settings → Skill folders, `skillFolders` in `config.json`) reach every session and load last, so they never replace a skill. A **bot's** own (`nadi.skillFolders` in its agent file, or legacy `noid.skillFolders`) load right after the project's. On the Computer a folder must be bound; it is offered, not isolated.
_Avoid_: external dirs (Hermes' word), skill roots, mounts

**Skill category**:
A folder path of 1 to 3 parts inside an Organize root (`devops`, `tools/git`) that holds skills. Every folder that already holds a skill is one; the owner saves more (at most 40). Organize never proposes moving a skill **up** its own branch: Classify flags such a row and it stays unless the owner's draft moves it.
_Avoid_: tag, group (a tool group is something else)

**Skills list**:
`skills:` in an agent file: the skills that bot may see and run. When it is absent, the bot gets every skill it can reach.
_Avoid_: allowed skills, grants

**Preload**:
`preloadSkills:` in an agent file: skills whose files go near the start of the bot's prompt, so the bot doesn't open them every session.
_Avoid_: warm trunk (except in plans and code), cache

**/reload**:
Re-apply the agent file's instructions, model and thinking, tools, skill choices, preloads and MCP grants to this session only, when it has no running or queued work. It doesn't move the session or reload `AGENTS.md` or global skill discovery.
_Avoid_: follow file, sync, refresh (for agent files)

**Fallback model**:
(To come.) The model a bot uses when its own is missing or signed out. It is set in Settings for every bot, and an agent file can override it.
_Avoid_: default model, backup model

**Approval**:
A card asking the owner before one call runs. Bots are autonomous (decision 3b), so approvals are kept only where the owner asks for them, such as the final press that pays.
_Avoid_: permission, confirmation, consent

**Vault secret**:
An API key, token or password the owner stores in the vault (`<dataDir>/secrets/vault.json`, plaintext, 0600) under an environment variable name, with the bots that may use it ticked (`pi`: sessions with no bot). Only the owner's private turns use it; subagents, guests and evals never do.
_Avoid_: credential (in prose), env var (for a stored secret), password vault

**Key proxy**:
(To come.) Outbound server proxy that injects an API key on the way out so neither the bot nor `bash` ever sees the key.
_Avoid_: secret broker (in prose)

**Secret box**:
The masked card `request_secret` raises: the owner pastes the value there, and it goes to the vault on its own route, never to the model. Chat only adds new names; replacing one is for Settings.
_Avoid_: secret prompt, ask (for a secret)

**Credentialed bash**:
A `bash` call with `secrets: ["NAME"]`: each named secret is set as that environment variable, and its value is shown as `[redacted]` in output. A bot that transforms a value (base64, slicing) can still print it: a documented limit.
_Avoid_: secret injection (in prose), env passthrough

**Spend limit**:
A cost limit that stops new work when reached.
_Avoid_: budget, quota

### Review and history

**Evals**:
The off-by-default extension for comparing prompts and skills in isolated model calls or temporary Docker trials (EV1a–c). The owner approves runs and can review the results.
_Avoid_: production run, benchmark gate

**Feedback report**:
A manual `report_feedback` submission, redacted before it goes into Nadi's private queue on the Host (`<dataDir>/feedback/reports.json`). It is not sent upstream.
_Avoid_: telemetry, public issue

**External history**:
The off-by-default extension for searching and reading explicitly granted sources from other harnesses (EH1a/b). The source files stay on the Host and Nadi reads them without writing to them. It does not import or index sessions in the background.
_Avoid_: imported sessions, shared memory

**Prompt size health**:
`npm run health:prompt` checks prompt sizes against review budgets. An overage can fail that command, but the regular suite only reports sizes by default. It is not a landing gate or a runtime cap.
_Avoid_: prompt limit, CI gate

### Planned (not shipped)

- **App ports via Caddy (APP2)**: Egress modes at app creation (open / restricted DNS / Tinyproxy allowlist); local app hosting via `Apps` extension is live.
- **Per-tool MCP deny**: Excluding specific MCP tools under a whole-server grant (`TOOL-GRANTS` follow-up).
- **Resilient web reader**: Shared concurrency semaphore, domain budgets, single jittered `Retry-After` owner and per-URL verification receipts for MCP web reader tools.
