# Nadi tool picker contract

The unscoped owner can read `GET /api/tool-groups` and use the existing `POST /api/bots/:id/tools` to save choices for a visible bot. Writes require `X-Pocket: 1`. The picker reads retained data: it does not connect to MCP, discover tools, start the Computer or run tools. `profileDefaults` describes the choices to save; optional `thisChat` describes a particular chat's actual exposure. The legacy editable `groups` and `extensions` fields and custom-group CRUD are unchanged.

## Edit bot → Tools

Search by tool or family, or select a family chip to narrow the list. Each installed MCP server with discovered tools has its own family. Switches edit grants, not whether the tool can run right now; a lock explains known availability blockers. A locked MCP switch names the server or pattern grant covering it. **Edit grant** jumps to that entry in **Advanced → MCP grants**. Changing the entry can affect every tool it covers. If tool groups fail to load, retry before editing group-dependent switches.

Choose **Apply template…** to copy a starting selection into the draft. **Save** applies it once; later template edits do not update this bot. A [followed group](#snapshot-or-follow) can still change as its membership changes. [Legacy template followers](#legacy-live-followers) must detach before editing tools.

The **Unsaved** count compares local tool and MCP grant changes with the bot's saved selection, including grants for tools that are hidden or not yet discovered. **Undo** restores the saved local tools, MCP grants and system capability settings in the draft; it does not undo a Save. Open **Advanced** to edit MCP grants and Codemode tools or [check access in a specific chat](#why-a-tool-isnt-available).

Switching off a default tool adds an exclusion; enabling an opt-in while using default working tools pins the current tool list. An exclusion from Everything installed still follows new installations. Computer maintenance for Om on Host is set in Om's agent file, not by Everything installed.

There is one Save for the sheet. Opening or filtering Tools, inspecting a recipe or diagnosing availability does not edit grants. Saving another section leaves untouched tool fields out of its request.

## Where Save writes

`GET /api/bots/:id/tools` returns `source` (also `profileDefaults.source`):

- `"file"` — **From agent file**. Save uses the bound file's current revision. Send `profileDefaults.file.revision` as `revision`; a stale revision returns `409` and never falls back to a write in Nadi. Nadi writes its own settings to the `nadi:` map (see [Agent-file keys and the shared keys](#noids-keys-and-the-shared-keys)). **Nadi never changes a shared key unless it is linked.**
- `"nadi"` — **Profile defaults: Nadi** (the current UI label for the Nadi owner store). The main bot, bots without a writable file, and pre-existing settings awaiting migration (including reader-check failures) use the owner store. Omit `revision`. No file is created. The [migration runbook](../ops/agent-file-migration.md) covers moving older policies into a file.

Current browsers accept the older `"noid"` source from an older server as `"nadi"`. Open tabs on the older browser code should reload when upgrading the server. Retire the browser fallback when old servers are no longer supported.

<a id="noids-keys-and-the-shared-keys"></a>

### Nadi's keys and the shared keys

`tools`, `excludeTools`, `mcp`, `skills`, `model` and `thinking` are **shared keys**: Pi and other compatible harnesses read the top-level copies. `nadi:` holds Nadi's own values for these and for Nadi-specific keys (`toolGroups`, `codemodeTools`, `system`, `excludeSkills`, `preloadSkills`, `noidFolder`, function models). Nadi reads each key from `nadi:`, then `noid:`, then the top-level field. Save leaves `noid:` in place. In this table, the effective entry is the first one present in `nadi:` or `noid:`:

| In the file                                  | Nadi uses                                                                       | A Nadi Save writes                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Effective entry is a value                   | that value                                                                      | `nadi.X`                                                                            |
| Effective entry is `null`                    | nothing: the app's default; no fallback to another namespace or top-level field | `nadi.X`                                                                            |
| Effective entry is `"@X"` (a **linked key**) | the top-level `X`, or nothing with a notice when it is missing                  | the top-level `X`. Clearing a linked key returns `409`; edit the file to unlink it. |
| Neither namespace sets `X`                   | the top-level `X`                                                               | `nadi.X`                                                                            |

Discovery resolves YAML aliases, but a Save that depends on an aliased namespace returns `409` before writing. Replace the alias with a map to edit it in Nadi. Only the exact quoted `"@X"` for the same key is a link; any other `@` value makes the file invalid. Links are hand edits: the Save has no field to make one. Model and thinking resolve per key, so a thinking-only Save keeps a shared model pin; every model write checks the pair the saved file will resolve to. `profileDefaults.fileKeys` reports each shared key as `"nadi"` (a value or `null`), `"shared"` (missing, so it falls back) or `"linked"`. `GET /api/bots/:id/model` reports `file.fileKeys` for model and thinking, and `GET /api/bots/:id/skills` reports `fileKeys.skills`. A first Save on an empty header writes a block YAML header with a one-line `nadi:` map. A candidate exceeding 32 KiB is refused.

Use **one** `POST /api/bots/:id/tools` Save. Omitted sections are unchanged. For example:

```json
{
    "revision": "<profileDefaults.file.revision>",
    "replaceLocal": true,
    "tools": ["read", "codemode"],
    "toolGroups": [],
    "excludeTools": [],
    "snapshotToolGroups": [],
    "mcp": ["server:tool"],
    "codemodeTools": ["read"],
    "system": { "mail": false },
    "model": "provider/modelId",
    "thinking": "medium",
    "skills": { "mode": "deny", "excludeSkills": ["skill-a"], "preloadSkills": ["skill-b"] }
}
```

`replaceLocal: true` with `tools: null` and no group or exclusion fields restores default working tools (written as `nadi.tools: null`, so neither the legacy nor shared `tools` list applies); `tools: []` keeps an explicit empty selection. Send only dirty sections. System flags merge by key; MCP and Codemode lists replace in full. Model and thinking are optional file defaults (`null` clears); only send them with a file revision and leave the original session's pick read-only. `GET /api/bots/:id/model` provides both the original pick and the file defaults. `thisChat.source` also reports `file` or `noid`; owner-started fresh chats use live tool, MCP and system-capability grants, but saving never rewrites their stored snapshots. An explicit `/reload` in a fresh chat applies file settings only to that chat; its tools keep following the bot. File Saves that change only skills or model defaults leave the original chat as it was. Old save routes remain for the transitional sheet; new clients should use the one Save above.

## Why a tool isn’t available

Open **Edit bot → Tools → Advanced → Why isn't this available?** and search for the tool. Pick **This chat** first to check a specific chat instead of the original bot chat. The sheet lists what to fix first. Its buttons open the existing editors; they do not change permissions.

`GET /api/bots/:id/tools/diagnose?tool=<name>` checks one tool; `?q=<text>` searches the catalogue. Both accept `conversationId` for a chat of that bot. Each result keeps the original `code`, `reason`, `nextStep`, `exposure`, and `turnChecked` fields and adds ordered `blockers` (`code`, `reason`, optional navigation `action`) and an optional `turnNote`. The Tools list can request `?picker=1` for the first runtime blocker per tool, keyed by local name or the raw `server:tool` grant. A turn note is not a blocker: the lookup does not simulate a turn. The older-permissions blocker applies only to chats that do not follow live grants.

### Skills and preload

`GET /api/bots/:id/skills` returns `mode: "all" | "allow" | "deny"`, `skills`, `excludeSkills`, `preloadSkills`, `notices`, and the whole environment-specific `available` catalogue, even in allow or deny mode. It does not wake a stopped Computer. Use the whole catalogue for the preload picker. `profileDefaults.skills` carries the same modes and lists without the catalogue.

- **All:** send `{ "mode": "all", "preloadSkills": [] }`; both access lists are saved as `null` under `nadi:`, so a legacy or shared `skills` list no longer narrows the bot.
- **Allow:** send `skills` and `preloadSkills`; preloads are added to the allow list.
- **Deny:** send `excludeSkills` and `preloadSkills`; preloads are removed from the deny list, and `nadi.skills: null` keeps a legacy or shared `skills` list out of it.

An empty preload list is stored as `preloadSkills: []`. A normal Save sets at most one access list. If a hand-edited file has both, the view reports allow mode with the effective allow list and a notice; Nadi enforces the effective `skills` minus `excludeSkills` (including on preload and explicit skill use). Deny mode is specific to Nadi: Pi does not read `excludeSkills` from `nadi:` or `noid:`.

**Known limit:** a Host bot with `bash` or `write` can edit its own agent file. Computer bots cannot reach that Host file. Skill selection controls Nadi's catalogue, slash commands and preload, not arbitrary file reads by a Host bot.

## Recommended rows

`recommended` is sorted by ID. Each row has `id`, `kind`, `label`, `description`, `members` and `source`. Serialize permissions and MCP grants from typed members, never from the row ID.

| `kind`            | ID and members                                                                   | `source`                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `plugin`, `evals` | `plugin:<module-basename>` (including `.ts`); `{type: "local", name, available}` | `{type: "module", file, status}`; `file` is a basename, not a path                                                              |
| `custom`          | Existing plain group ID; `{type: "local", name, available}`                      | `{type: "local-group", builtIn, owner, contributors: [{file, status}]}`; the two flags indicate whether those definitions exist |
| `mcp`             | `mcp:<server>`; `{type: "mcp", server, name, exposure}`                          | `{type: "mcp-server", server, status: "discovered"}`                                                                            |
| `permission`      | `permission:<key>`; `{type: "system", key, tools}`                               | `{type: "system-policy"}`                                                                                                       |

Plugin membership comes from a module's own successfully installed tools, not tools it wraps or imports. `toolGroupExclude` opts owned names out of the automatic group; custom contributions still work as before. System, MCP, trial-only, explicit-only and main-only maintenance tools do not join automatic groups. External history stays a separate opt-in, with its existing group and source grants. Failed replacement leaves the previous membership (`reload-failed`); disable or deletion removes membership. A disabled module is never imported for metadata. `plugin:noid-evals.ts` is one `evals` row, empty when disabled. It lists only the five ordinary Evals tools, never `eval_mcp`; selecting it does not enable Evals or grant run approval or source access.

Permission rows describe `mail`, `intercomDirect`, `botSettings`, `sessionTools`, `sessionHistory`, `sessionHistoryPi` and `desktop`. `session_read` belongs to both `sessionTools` and `sessionHistory`; `sessionHistoryPi` is a flag with no tools. Save `system[key]` to toggle one; the described names are not local picks. `chat_search` is built in, not a permission row or kit choice. Existing `system.chatSearch` values remain readable for compatibility with the legacy excerpt mode. No change to main/derived/Computer restrictions, live delegation recipients or the `bot_settings` opt-out.

## Local picker state

- Put local tools not covered by any recommended row in **Other**. Take the union of the Tools response’s top-level `tools` and `profileDefaults.rows`, then remove names already covered. This catches ungrouped `toolGroupExclude` names, tools from nonstandard module basenames, and explicit picks that are not installed.
- Use `profileDefaults` for effective local state. When `usesDefaults` is true, a name is on if `tools[].defaultOn` is true and the name is not in `profileDefaults.excludeTools`. Otherwise a name is on only if its entry in `profileDefaults.rows` is `available` and its first `provenance` entry is not `"excluded"`. Do not infer this from legacy `tools[].on`, which can show group-derived tools as off.
- Local rows can overlap (for example, `browser`). Dedupe by tool name when computing state and saving picks.

## Built-in local groups

| ID                      | Members                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `core-coding`           | `read`, `write`, `edit`, `bash`                                                                        |
| `research-web`          | `browser`                                                                                              |
| `nadi-chat-tools`       | `ask`, `session_title`, `report_feedback`, `request_secret`, `list_secrets`, `write_dotenv`, `set_env` |
| `nadi-memory-tools`     | `memory`                                                                                               |
| `nadi-scheduling-tools` | `schedule`, `watch_pr`                                                                                 |
| `nadi-artifact-tools`   | `artifact`                                                                                             |
| `nadi-tool-helpers`     | `codemode`, `tool_search`                                                                              |

A tool can appear in both a built-in group and a plugin group; picking both adds it only once.
Groups do not enable extensions. Only installed members are available; for example, `session_title` is contributed by its own module.

`team` is picked by name (Edit bot → Extensions → Agent teams) and runs both quick workers and linked sessions. The older `subagent` tool and its `nadi-subagent-tools` group are retired: a saved selection, template or agent file that still lists either now grants `team`, unless it also excluded `subagent`: then it gets no `team` from it, and a template override, or a selection with a tool group (an owner definition may have listed `subagent`), that excluded `subagent` excludes `team` unless it names `team` itself.

Together, the local groups and the Evals row cover all bundled working tools. System tools and discovered MCP tools have separate rows.

`GET /api/tool-groups` returns `explicitOnly: [{name, reason}]` for the bundled exceptions that are outside both groups and permission rows: the four main-bot overseer tools, `computer_maintenance` (which the main bot on Host must pick explicitly), `classify` and `skill_sort_dry_run` (they spend the owner's classifier budget; being outside the built-in groups does not turn them off for default-tools bots), and `eval_mcp` (Evals trials only). This metadata explains why those tools are not grouped; it does not grant access. The same response’s `installedLocal: [{name, optIn}]` lists local picks in the template editor, whether or not they belong to a group.

## Snapshot or follow

Generated rows advertise `selectionModes` as `[{mode: "snapshot", label: "Pin these tools"}, {mode: "follow", label: "Always, including its changes"}]`. Save the desired **complete local selection** through the ordinary Tools endpoint:

- **Snapshot (default):** put generated IDs in `snapshotToolGroups`. A non-empty list replaces the whole local selection (`tools`, `toolGroups`, and `excludeTools`); send any picks, group refs, or exclusions you want to keep. At Save, the server adds the requested groups’ eligible, non-excluded members to exact `tools` picks. An empty `snapshotToolGroups: []` is treated as omitted when none of the three local fields is sent. An unavailable or empty group requested for snapshot returns `409` identifying the group; no part of the Save is applied. No dormant snapshot or extra field is stored.
- **Follow (explicit):** put generated IDs in `toolGroups` alongside any legacy group refs. `profileDefaults.followedPluginGroups` lists `{id, mode: "follow"}` even when a followed group is missing or disabled. It contributes nothing until eligible tools are available, never default working tools. Owner-started chats resolve the current eligible names; frozen chats keep their existing selection. Switching to snapshot removes that selector in the same replacement, even if both fields contained its ID.
- Use `excludeTools` to subtract names and `tools: []` for an explicit empty list. `toolGroups` refs belong only in local selection fields (including agent files); definitions and contributions still use plain IDs. Generated basenames use 1–128 ASCII letters, digits, underscores, hyphens or dots, excluding `.` and `..`. Snapshots are resolved before the file write or owner-store commit.

Frozen sessions are not updated. The ordinary Tools Save updates the original session as before and refreshes owner-started fresh chats and owner forks. The separate `followFile: true` reset clears saved Nadi policy; it does not undo a file edit. The transitional local-only **Follow agent file** action and `/reload` are not policy rollback. For an exact rollback of mixed policies, use the verified stopped backup and account for intervening work. Before booting a version without generated selectors, replace persisted `plugin:` refs in files and overrides with the intended exact picks (use `tools: []` where intended); older parsers can reject the entire file. Do not reuse fresh sessions created with unwanted access.

## MCP grants

MCP rows use only enabled servers' retained, discovered current-generation catalogues. Hidden tools are labelled in Advanced, not in the flat list. Prefix **All** and **None** edit exact picks only, leaving server-wide and pattern grants alone. The rows contain no connection settings, schemas, summaries or raw errors. Prefix headings are client-side only. Construct an exact grant as `server:name` from the raw member fields, not its alias or the heading.

Start ordinary edits from `profileDefaults.mcpGrants`, the complete native list, not `mcpExactGrants`, so grants for hidden or undiscovered tools are preserved. `mcpExactGrants` lists exact picks matching displayed members; `mcpInherited` lists `{server, name, grants}` for displayed members covered by bare-server or glob grants, even if also picked exactly. Do not remove those expressions on an ordinary edit. If the owner explicitly converts one server, tell them this drops unlisted and future coverage. Starting from `mcpGrants`, remove **every** grant for that server (bare, glob and exact): compare the part before the first `:` (or the entire grant if there is no `:`) to the literal server name. Add the remaining displayed exact picks for that server and leave every other server's grants intact. Send it in the existing Save (`mcp` replaces the entire list; omit it to leave MCP alone). Direct, Codemode and Deferred exposure and their prerequisites remain the server's native rules.

## Tool templates

A **tool template** is a named starting set of tools for bots: local tools, MCP grants and all five system flags. Templates live in one owner file, `~/.agents/nadi/tool-templates.yaml` ([example](../examples/tool-templates.yaml)), with at most 16 entries. Each entry can set `label`, `description`, `allTools`, `toolGroups`, `tools`, `excludeTools`, `mcp` and `system`; unknown fields and YAML aliases make the whole file invalid. `tools` is required unless `allTools: true`: a list selects exact names (`[]` is intentionally empty), and `tools: null` means default working tools (including future defaults but not tools that require an opt-in). It can be combined with exclusions, not groups. A `skills` field is reserved and ignored with a notice. A bad file lists no templates and reports a fixed reason (`missing` or `invalid`), never a path or parser text.

A template applies **once**: when you save it, to the bots you check in the same confirmation, or when you pick it in Edit bot → Tools → **Apply template…**. Nothing follows a template afterwards. Applying one changes only the tools, MCP grants and capabilities of the bot's original chat; that chat's skills, preloads and other settings stay as they were. **Apply template…** leaves alone a key the agent file links to a shared list (`"@tools"`, `"@mcp"`) and lists it as skipped. Its Save sends `fromTemplate: true`, and such a Save that would write through a linked key returns `409`. A bot's `nadi.template: <id>` (`noid.template` is a fallback) is only a display tag: Settings lists those bots first, and authorization never reads it. **Everything installed** (`allTools: true`, used by Full) is copied as the exact installed working tools of that moment, including opt-ins such as `image` and drop-in extension tools; `excludeTools` still subtracts. Capabilities, MCP grants, trial-only tools and Computer maintenance remain separate.

### Saving a template and updating bots

In **Settings → Tools → Templates**, Preview shows the recipe's changes and every bot as a card with a checkbox, **off** by default. **Save template only** changes no bot. With bots checked, **Save & apply to N bots** also updates them, in one of two ways chosen in the same view (each card's `+ / −` lines follow the switch):

- **Changes only** (the default): adds and removes exactly what this edit changed, so each bot keeps its own extras. An edit that switches Everything installed or default working tools on or off, adds named tools or groups to a bot on default working tools, or removes something the bot would still have through its own groups, defaults or a broader MCP grant cannot be applied this way; that card says why and offers **Replace tools** for that bot. Removing a bot's last tool group leaves it with no local tools (`tools: []`), never default working tools.
- **Replace tools**: sets the bot's local tools (with the template's exclusions), MCP grants and capabilities to the template. It never changes skills, preloads, delegation, instructions or Host/Computer placement, nor Om's bot mail or an existing Computer maintenance grant. A removed exclusion is shown as a gain of access.

MCP entries are stored policy: an exact grant whose tool the catalog does not show right now (MCP off, server undiscovered) is still saved, and listed as such.

All routes are for the unscoped owner; writes need `X-Nadi: 1` (`X-Pocket` still works).

- `GET /api/tool-templates` returns `{revision, file: {state, reason?}, legacy, templates: [{id, label, description, recipe, grows, bots: [{conversationId, name, mode?}]}]}`. `bots` lists the bots tagged with the template; `mode: "follow"` marks a legacy live follower. `grows` lists what grows on its own: `allTools: true`, `tools: null`, and MCP globs or bare servers.
- `POST /api/tool-templates/preview` with `{id, recipe}` writes nothing. It returns the normalized `recipe` or field `errors`, `changes` against the saved recipe, the file `revision`, `followers` (legacy live followers that block a Save) and `candidates`: one per bot, tagged bots first, with `{conversationId, name, main, tagged, revision, replace, delta?}`. `replace` and `delta` each hold the `patch`, the effective `diff` (local names, concrete MCP tools, `live` expressions and `system` flags), `stored` (MCP entries and exclusions as written, independent of the catalog), `conflicts` and `skipped`.
- `PUT /api/tool-templates/:id` with `{revision, recipe, bots?: [{conversationId, revision, mode: "delta" | "replace"}]}` saves the entry by its line range, keeping every other byte and comment of the file. Before writing anything it checks the file revision, that no bot still follows the template live, and every listed bot's preview `revision`; any mismatch returns `409` and writes nothing. Each bot is then written on its own: the response adds `outcomes: [{conversationId, name, status: "applied" | "stale" | "failed", reason?}]`. The writes are not one transaction; a bot that failed keeps its tools, and the template stays saved. A bot whose file was saved but whose chat could not be updated reports `failed` with "File saved, but live projection failed — reload or retry."
- `DELETE /api/tool-templates/:id` with `{revision}` removes that entry; it returns `409` while any bot, retired or active, still follows that ID live. IDs are stable; rename the `label` instead. A missing file returns `409`: the rollout seeds it, and the app never creates it.

### Legacy live followers

Older versions let a bot **follow** a template live (`templateMode: follow`, with optional per-field `templateOverrides`). Such a bot keeps exactly the access it had: Nadi still resolves its recipe and overrides, and a missing or unreadable recipe or an invalid mode still cuts the inherited grants (`unresolvedTemplate`) rather than falling back to the bot's own fields. Its tools can't be edited, and its template can't be saved or deleted, until it is detached. A link without a mode, or `templateMode: compare`, is a tag.

**Detach (keep current access)** in Edit bot → Tools, or beside the template's Save, writes the bot's resolved access as its own settings, removes `templateMode` and `templateOverrides`, and keeps `template` as the tag. Preview with `POST /api/bots/:id/tools/template-preview` and `{action: "detach"}`, then send the same body plus the returned `revision` to `POST /api/bots/:id/tools/template`; a changed bot, file (including its mode bits) or templates file returns `409`. The access is the same at that moment; Everything installed becomes the exact tool names, so a detached bot no longer grows with new installations. Detach refuses while the recipe can't be read, never pins a closed state over the bot's own fields, and never writes through a shared `@` link. For file-owned bots (including bound Om) the result is written under `nadi:`; Nadi-owned bots keep it in Nadi. Copying into an agent file uses its existing limit of 256 explicit tool names.

Detaching rewrites agent files in `~/.agents/agents/` and saving rewrites `~/.agents/nadi/tool-templates.yaml`; the stopped backup of `~/.nadi` does not include them. Copy those files before a migration you may want to undo.

### One-shot template preview API

`GET /api/bots/:id/tools?template=<id>&mode=reset|add` adds `template: {id, mode, baseRevision, previewOnly, patch, diff, skipped, grows, originalSession}` without writing:

- **Reset** (`mode=reset`, the default) replaces the template's sections. Groups and Everything installed resolve against the installed, eligible tools and are copied as exact names. `tools: null` keeps default working tools, including future defaults.
- **Add what's missing** (`mode=add`) starts from the bot's stored selection: it never removes, never re-adds an excluded name and never turns a flag off. If the template adds a local tool to a bot on default working tools, Add pins the current working tools plus the new ones.
- `skipped` lists template names that are not installed or not eligible (`tools`), missing groups (`groups`), exact MCP grants with no discovered tool right now (`mcp`, still part of the patch), and sections left alone because the bot links them (`linked`: `local`, `mcp`, `system`). A linked `tools`, `toolGroups` or `excludeTools` skips the whole local trio.
- `originalSession: {differs, added}` warns when the bot's original chat has its own narrower policy: a Save projects onto that chat too, and `added` is what it would gain.

To apply, send exactly `patch` plus `template: "<id>"` and `revision: baseRevision` in one `POST /api/bots/:id/tools`. A missing or stale revision returns `409` and writes nothing. A patch that would write through a linked key returns `409`. A Save with only `template` (or `null` to clear the tag) changes no policy. Bots saved in Nadi (including the main bot) get preview only here; use the template's Save instead.

**Recovery.** A Save also projects the original chat's policy, so restoring the agent file alone is not a rollback. Before the first policy-changing template Save on the real deployment, take the verified stopped `~/.noid` backup and exact copies of the agent files. After an ambiguous Save (a phone timeout), read back the file, the original chat and a fresh chat's access before retrying. Don't reuse sessions created with unwanted access.

### Diagnosing a tool

`GET /api/bots/:id/tools/diagnose?tool=<name>[&conversationId=<chat>]` returns `{tool, code, reason, nextStep, exposure, turnChecked}` for that tool in the original chat or a specified chat of this bot. Omit `tool` and optionally pass `q` to search known names (`{tools, total}`, up to 100 results). Diagnosis never executes tools or evaluates turn eligibility. `direct_turn_unchecked` means the tool is declared directly but still has its own effect-time guard. `not_exposed` means granted but not directly callable or reachable through either enabled deferred surface in that chat.
