# Troubleshooting Nadi & Om

## Tool Missing or "Tool X is not available"

1. **Check `<deferred_tools>`:** tools like `browser`, `schedule`, `routine`, `gate`, `webhook`, `watch_pr`, `background`, `antigravity`, and deferred MCP tools are not offered on turn 1. Call `tool_search({ query: "<exact_name>" })` first.
2. **Non-Claude models:** after `tool_search`, call the tool through `codemode` (`await tools.<ident>({ ...args })`) instead of calling it directly.
3. **Bot policy / tool groups:** if the tool is not in `<deferred_tools>` or `codemode` `ALL_TOOLS`, the bot does not have it granted. Tell the owner which tool or group to enable in **Edit bot → Tools** or **Edit bot → MCP** — never try to bypass a missing grant.
4. **MCP server unavailable:** if a tool returns `MCP catalog unavailable`, tell the owner to reconnect the server in **Settings → MCP Servers**. Do not fall back to `browser`/`desktop` to work around an unauthenticated MCP server.

## Tool Schema / Validation Errors

- **`additional property ... is not allowed`:** check exact parameter names in the tool's schema (or `describeTool(name)` in `codemode`). Do not wrap parameters inside `{ arguments: ... }`.
- **Mode/action mismatch (e.g. `bot_delegate`, `artifact`, `routine`):**
    - `bot_delegate`: pass **either** `{ profile, chat, brief, reason }` to start **or** `{ id }` (plus optional `includeAnswer: true`) to check status — never both, and never `{}`.
    - `artifact`: pass `id` + `title` + **exactly one** of `content`, `edits`, or `path`.
    - `external_history_search`: `sources` expects exact **source IDs**, not harness names like `"hermes"`. Omit `sources` (or pass `listSources: true`) first to discover valid IDs.
- **Repeat guard stop:** if a tool fails 5 times identically (or loops 25 times), Nadi's repeat guard blocks the next call. Change strategy, inspect the error, or report the blocker plainly to the owner.

## Interrupted Tool Calls After Restart

Nadi runs are durable across restarts, but replay-unsafe calls cut off mid-flight return an `"interrupted"` error because side effects may already have happened:

- **Never retry blindly** (especially `bash`, `write`, `bot_delegate` `send`, `session_send`, or MCP mutations).
- **Inspect actual state first** (`read`, `git status`, `sessions`, `session_read`, `bot_delegate` `list`, or a read-only query), then only perform what did not happen.

## Skills Not Showing

1. **Wait up to 30 seconds** (discovery cache TTL) or start a fresh request.
2. **Host project `.agents/skills/`:** requires project trust — check `/trust` or `⋯ → Project trust`.
3. **Computer extra skill folders:** must sit inside a **mounted** bind in **Settings → Computer → Folders** (saved drafts apply only after **Recreate computer**). Check **Settings → Skills → Folders** for Computer mount status (`mounted` / `unreadable` / unbound).
4. **Depth/size bounds on Computer:** discovery scans up to 3 folder levels, 500 entries per folder, 5 s deadline, 256 KiB max per `SKILL.md`.

## Computer Busy, Rebuild, or Docker Errors

- **Waiting for idle:** Restart/Recreate/Rebuild waits for active tools, open Terminal shells, browser tabs, or a Desktop hold. Check **Settings → Computer** for what is blocking it.
- **Disk headroom refused:** builds require >= 5 GiB free on Docker's storage root (and `NADI_DOCKER_CONTAINERD_ROOT` on containerd-backed Docker engines).
- **Previous-good recovery:** a failed build keeps the running Computer untouched. Post-commit rollback uses the retained previous-good image ID (`docs/ops/computer-image-recovery.md` on Host).
- **App publishing won't start:** verify the registry entry has a matching `launch/<port>.json` (including on 12100; there is no bundled homepage). Inspect `run/<port>/runtime-port-home.log` and `ss -ltn` inside the Computer; restart an enrolled app with `/usr/bin/python3 -I /opt/nadi/app-home/app_runtime.py --stop <port>`.

## Models, Providers, Vision & Transcription

- **Provider sign-in expired / 401:** direct the owner to **Settings → Models → Providers** (or `pi` → `/login` on Host).
- **Compaction / Vision / Classifier model errors:** configured in **Settings → Models → Task models** (compaction, classifier) and **Images** (vision) (per-bot overrides live in the agent file's `nadi:` map). Classifier failures return `pending` with a fixed reason; an invalid key pauses the classifier for 15 minutes.
- **Transcription off:** requires a configured OpenAI-compatible URL in **Settings → Models → Transcription** (e.g. `http://127.0.0.1:8786/v1`).

## Subagents & Delegations Stuck

- Check `team(action="status")` or **Rail → Subagents board**; stop a wedged worker with `team(action="stop", to=...)`.
- Check a delegated bot with `bot_delegate({ id: "delegation-..." })` or `bot_brief({ name: "..." })`; if it is waiting on an owner approval, link `[its title](/s/ID)` so the owner can approve or deny.
