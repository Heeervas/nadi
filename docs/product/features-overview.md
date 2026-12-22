# Nadi feature map

A complete, condensed map of what Nadi ships today, verified against the codebase. For first-run setup see the [README](../../README.md); for deeper per-feature behavior notes see [features.md](features.md); for workspace and permission boundaries see [how-nadi-works.md](../how-nadi-works.md).

## 1. Bots, Om, starter packs and agent files

- **Om, the main bot.** Always present on first launch and driven by `~/.agents/agents/om.md`. Om delegates by default and handles quick tasks directly. Setup installs Assistant automatically. Never overwrites an owner-authored `om.md`.
- **Curated starter packs.** Opt-in packs install ready-to-use specialist teams, wire built-in skills, and create matching sidebar folders automatically:
    - **Skills:** Skill Curator, Skill Finder
    - **Developer:** Dev Coordinator, Scout _(read-only)_, Researcher _(shared with Marketing)_, Builder, Reviewer _(strictly read-only)_
    - **Marketing:** Marketing Lead, Researcher, Writer
    - **Home:** Coach, Watcher
- **Custom bots and lifecycle.** Create bots with custom names (or model-suggested titles), roles, instructions, workspaces, robot faces and animation styles; edit settings inline (with one-tap Undo cards when a bot edits its own settings), rename with delegation updates, retire and restore, or move eligible bots between Host and Computer with previewed file copy and wake-route controls.
- **Markdown agent files (multi-harness).** Discovers `.md` profiles in `~/.agents/agents/`, `~/.pi/agent/agents/` and `~/.claude/agents/` with live sync, per-harness `nadi:` frontmatter overrides, an in-app Markdown editor with revision checks, and `/reload` to apply edits to an idle chat.
- **Fresh bot chats and Bot Home.** Open separate fresh conversations from a bot's profile (optionally without Samskara), organize them into folders, pin favorites, and preview recent replies or artifacts.

## 2. Multi-bot coordination, groups and subagents

- **Two orchestration tools.** `team` runs workers in the caller's own folder and permissions; `bot_delegate` works with the owner's other bots. Both use the verbs `start`, `send`, `ask`, `reply`, `list`, `status`, `stop` and `read`, and each verb keeps the permission it had before. `session_start` and `session_send` stay with Om.
- **Tracked delegations (`bot_delegate`).** Delegate tasks to permitted bots in a new or existing chat (or a new one from a Group) with optional model/thinking override, project folder (on Host, or for a Computer bot an existing Computer folder or active bind, never created), compact follow-up `refs`, `(resourceKey, role)` concurrency soft-guard, live child status and subtree inactivity watchdog, read-only receipt search/read, **Stop task** and automatic result delivery back to the caller.
- **Bot messages and roster (`bot_delegate` `list`/`send`/`ask`/`reply`, `bot_brief`).** Inspect teammates' roles, workplaces and availability, correct a running Group delegation by receipt, exchange notes and questions between live sibling tasks (direct mail to an original chat requires a separate grant), or ask Om for a team brief. Bot mail grants `bot_delegate`; without a delegation list a bot only answers live teammates (`list`, `send` or `ask` with `peer`, `reply`).
- **Group threads.** Send to all members or select specific bots from the `@` menu. Replies, tool activity summaries, and published artifacts appear in the thread. Set each member's Model, Thinking and Fast, change group membership, or use **Stop** to end group activity and clear waiting messages. Delegated work has its own **Stop task** control.
- **Subagents and Agent Teams.** Spawn persistent background subagents (inspectable on the Subagents board, steerable, with automatic parent reports) or linked ordinary sessions; `team` runs both (quick and session modes) and exchanges steering updates; the older `subagent` tool is retired, and a stored grant of it now grants `team`.
- **Antigravity runs (optional, Host).** Start, steer, inspect, resume and stop explicitly granted local Antigravity runs with a live run viewer, Linux `systemd` user-scope survival across Nadi restarts, configurable idle watchdog, and non-Group Lineage visibility.

## 3. Skills and prompt engineering

- **Built-in skills (10 bundled on Host and Computer).** `om`, `agent-team-orchestration`, `workspace-organization`, `skill-optimizer`, `systematic-debugging`, `code-review-and-change-brief`, `source-backed-research`, `channel-copywriting`, `web-monitoring` and `radar-design`.
- **Multi-root skill discovery.** Resolves `SKILL.md` packages from project, Pi, shared, extra global/per-bot folders and built-in `/opt/nadi-skills/` with project trust controls, per-bot allow/exclude lists, and prompt preloading (`warm-trunk`) with token-budget previews.
- **Skill curation and organization.** Recommend skills for a bot as an unsaved draft, classify and organize skill libraries into category folders with previewed Git commits and one-click undo, or **teach by demonstration** by recording Computer desktop steps and screenshots into a reusable skill (secrets stripped).

## 4. Tools, safety, MCP and secrets

- **Tool groups and templates.** Toggle coherent tool families (`code-read`, coding, web research, delivery, memory, reminders, media) or custom groups, and apply starter templates once (`Full`, `Dev`, `Review`, `Research`, `Assistant`, `Read-only`).
- **Built-in read-only search.** `ls`, `find` (`.gitignore`-aware) and `grep` (literal/regex with context) work across both Host and Computer without requiring shell access.
- **Codemode and deferred tool search.** Batch and chain tool calls inside sandboxed JavaScript with nested-call safety preserved, and discover/load deferred tools on demand (`tool_search`).
- **Approvals and Lancet Guard.** Risky actions raise tappable Approve/Deny cards in chat (and on Peek tiles / Priority sidebar); optional Lancet Guard policies gate commands and edits, plus repeated-call loop protection.
- **MCP servers.** [Connect a Streamable HTTP MCP server](customizing.md#mcp-servers-in-settings) in Settings, then grant tools to each bot that needs them. Connecting does not grant access. Exposure controls how a granted tool is offered: `codemode` (the default), `direct`, `deferred` or `hidden`. The server's **Ask before each call** switch controls approval separately and is off by default.
- **Secrets vault.** Request secrets from the owner via masked input cards (`request_secret`), inject allowed secrets into single shell commands on the Host or the Computer with automatic output redaction, or, on the Host only, write permitted `.env` / non-secret environment variables.

## 5. Memory, context and search

- **Built-in lessons (`memory`).** Nadi starts with its native memory when no extension choices are saved. It keeps project and global lessons, with owner auto-save and a guest approval queue. Add a lesson with `/remember` or manage saved lessons in the Memory sheet.
- **Samskara memory.** The bundled [Samskara extension](../extensions/writing/built-in.md#samskara-memory-nadi-samskarats) is an alternative to native memory. Only one can be active. First-run setup suggests **Samskara** on a new install when it detects the bundled launcher; continuing with **Samskara** selected enables it. Once enabled, automatic context is on by default for eligible turns. Turn off **Include Samskara automatically** for a bot, or choose **Start without Samskara** for one new chat. Neither changes tool grants. The default context budget is 8,000 tokens.
- **Context hygiene.** Dedicated compaction model + thinking level, verified summary source citations, automatic inactivity refresh, `/compact`, `/reset`, `/clear`, `/instructions`, built-in in-chat search (`chat_search`), cross-chat session history (`session_read`), and opt-in private external-history search.

## 6. Docker Computer, Desktop, Terminal and Browsers

- **Shared Docker Computer.** Optional Linux container preloaded with Node.js, Python, uv, Git, `gh`, ripgrep, `fd`, SQLite, ffmpeg, Pandoc, ImageMagick and Chromium; persistent home and Homebrew volumes; idle auto-stop and safe idle-gated recreate/rebuild with previous-good image retention.
- **Managed workspaces and Host binds.** Automatic `~/Nadi/computer/` ↔ `/nadi` read-write bind on Linux, Windows Docker Desktop and macOS Docker Desktop, plus up to 16 optional Host folder binds (read-only or read-write) on native Linux.
- **Desktop and Terminal.** Shared Linux GUI desktop with screenshot streaming, mouse/keyboard control, bot leasing and owner takeover; up to 4 persistent interactive Computer terminal tabs.
- **Package management and Computer apps.** Install custom apt/npm/PyPI image packages or shared `nadi-packages` (`npm`, `uv`, `brew`), and publish owner-requested Computer web apps on private proxied ports `12100–12109` with watchdog restart.
- **Built-in Chromium and Camofox browsers.** Real browser automation (navigate, snapshot, click, type, responsive viewports, uploads/downloads, console/JS, payment-confirmation guard) with a live interactive Browser panel, shared owner sign-ins, and optional **Camofox** engine with per-bot profile isolation.

## 7. Models, providers and function models

- **Any Pi provider + Claude Code CLI.** OAuth and API-key sign-ins via Pi's shared provider store, live endpoint model discovery, expired-token warnings, per-session model & thinking-level picker, plus local signed-in `claude` CLI models with session reuse (`--resume`).
- **Dedicated function models.** Independent model selections for **Default (+ reasoning)**, **Session titles**, **Compaction (+ thinking)**, **Vision** (describe / native / on-demand), **Classifier** (cloud or local CPU Pulse Nano) and **Audio transcription**.
- **Image generation and editing.** [Opt-in image tool](customizing.md#image-generation) for Host and Computer bots, with inline previews and original files in the workspace.
- **Prompt cache keeper.** Keeps eligible provider prompt caches warm during tool waits when cheaper than a cache miss.

## 8. Automation, triggers and evals

- **Routines and scheduled messages.** Use `/schedule` or the `schedule` tool for a message in the same chat. Use a [routine](routines.md) for a job with its own history, **Run now**, a delivery choice, optional CodeMode program filters with approved actions and classifier branching, or a spend cap for model runs.
- **Gates, webhooks and PR/repo watches.** A webhook handles posts from another service (including webhook-triggered program routines). A [gate script](routines.md#gate-script-contract) can decide whether a scheduled routine or a generic webhook wakes a bot. Signed GitHub webhooks cannot use a gate. A **Script only** routine delivers script output without waking a model. PR watches (`/watch`, `watch_pr`) and repository watches check GitHub for changes.
- **Done-when goals and background commands.** `/until <check>` re-runs a verification command up to 5 times until green; Host `background` commands survive server restarts.
- **Evals (off by default).** Compare prompts, skills, tools or models across cases in isolated completions or ephemeral Docker trials (`eval_list`, `eval_draft`, `eval_run` with owner approval, `eval_report`) with pinned MCP access.

## 9. Phone-first UI, durability and multiplayer

- **Durable execution (Pi Durable).** Every model turn, tool call, queue item, schedule and subagent commits to SQLite (`pocket.sqlite`). Restart mid-run and work resumes seamlessly.
- **Phone-first PWA and desktop workspace.** Installable home-screen app, thumb gestures (swipe back, swipe to Files, pull-up Places, drag-to-close sheets), unified Bots/Groups sidebar with folders and pinning, Priority/Recent/Folders/Archived session views, Peek tiles, Ctrl/⌘+K Launcher, and keyboard shortcuts (`?`).
- **Rich conversations and code review.** Folded tool timelines with inline word-level diffs and live output, Markdown/syntax/Mermaid/math rendering, versioned Artifacts viewer (HTML/Markdown/SVG), Question cards (`ask`), Files tree, Changes diff viewer with per-file undo, Git branch & worktree switching, `@file` mentions, `!shell` commands, steer/queue/hold controls, voice dictation and Markdown export.
- **Multiplayer.** Live presence and typing indicators, people-only side chat with quotes and `@mentions`, reactions, pins, shared notes, Take-turns steering, roles (owner/guest/viewer), expiring invite links/QRs and spend limits.
- **Themes, robot faces and live self-editing.** Built-in looks (`Nadi`, `Lantern`, Omarchy palettes including `Violet` and desktop-following themes), customizable animated robot avatars with pose previews, plus live reload for `web/` and drop-in `extensions/` + Extension Gallery.

## 10. Operations, phone access and recovery CLI

- **Zero-friction setup and onboarding.** `install.sh` / `install.ps1`, `nadi doctor` (`--json`), and a 6-step first-run wizard with Finish-later resume.
- **Remote and phone access.** `local`, `lan`, `cloudflare`, `tailscale`, and `tailscale-serve` access modes, plus `nadi phone --qr` to publish an already-running server over Tailscale HTTPS with a one-time 15-minute owner sign-in link and QR code.
- **Service, backup, restore and update.** `nadi service install|status|uninstall` (Linux systemd, macOS, Windows), verified `nadi backup` / `nadi restore`, and backup-first `nadi update` for both Git and ZIP installs.
