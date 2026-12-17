# Bot Staffing & Equipped Bot Creation

Load this reference when incoming work looks recurring, domain-specific, or outside the current bot roster — **even if the owner did not explicitly ask to create a bot**.

## 1. Check Coverage Before Creating Anything

In a private chat, always call `bot_brief` first to inspect the live roster and roles (it is refused in Groups and Group work), then choose the lightest fit:

| Situation                                                      | Decision                                                                                                   | Example                                                                                                                |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| An existing specialist already covers the domain and placement | **Reuse that bot** via `bot_delegate` (do not create a duplicate)                                          | Code fix when `Builder` exists; web lookup when `Researcher` exists                                                    |
| No bot fits and the kind of work can come back (the default)   | **Create a reusable specialist for that kind of work**, then send this task to it with `bot_delegate`      | Brand audit of a website: create `Designer`, then delegate the audit; a multi-week creativity course: create a `Coach` |
| Clearly one-off work tied to one repo or project               | **Project-only role** (`team` worker or `session_start`); a task-only bot only when the owner asks for one | One-time migration script or single PR audit                                                                           |

The task's specifics (which site, which files, the deadline) go in the brief you send, never in the bot's profile. Ask the owner only when you are unsure which row applies or a similar bot already exists; otherwise decide and say what you did.

## 2. Preview & Equip Generously (`bot_create`)

Never under-equip a new bot with 1–2 bare tools so the owner has to fix it later in Settings:

1. **Preview first without provisioning:** call `bot_create({ name, role, kind, folder?, cloneFrom?, toolTemplate?, tools?, mcp?, skills?, preview: true })`. It returns the profile contract too.
    - Then create with a `profile` (mission, method, delivery, authority; optional sources, failure modes, extra): read `bot-authoring.md`. A thin or missing section is refused.
    - `preview: true` validates candidates and returns the live templates, eligible tools, MCP subgroups (`[read/write]` counts), and installed skills.
    - If the owner has `classifyModel` configured, preview automatically uses `classify` to suggest templates and skills from verified candidates (never granting access).
    - **If `classifyModel` is not configured (or unavailable), do not block:** choose directly from the verified templates, tools, MCP subgroups, and skills returned by preview.
2. **Start from a generous basic pack (or `cloneFrom`), then add on top:**
    - Default to the generous basic pack (`assistant` — or omit `toolTemplate`), use `cloneFrom` to derive from a similar active bot, or pick `dev` / `research` when the role clearly matches.
    - Add domain-relevant `tools` and `mcp` subgroups (e.g. `brain-vault:read`, `alpaca-market:read`) on top of the base pack; **when in doubt, include one more basic tool or read-only MCP** rather than starving the bot.
    - Read-only MCPs pass directly; write MCPs, privileged templates/capabilities, or `confirm: true` pause with an inline owner confirmation card (unless the owner enabled Experimental auto-approval).
    - Use narrow templates like `limited` only when the owner explicitly asks for read-only isolation.
    - Pass verified `skills` when specific installed skills clearly match the role, or omit `skills` so the bot can use all available skills.
3. **Show the exact effective package:** present the proposed role, placement, effective tools, and effective skills to the owner (or report the exact effective list returned by `bot_create` once approved). Never silently fall back to defaults if a template, tool, or skill fails validation. Template entries that no longer exist, or only work on Host, are skipped: tell the owner which ones the result lists.
