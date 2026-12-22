# Changing how Pi works, without code

Most changes that people ask for need no code: "always use pnpm", "review the way we do it here", "never touch the migrations". Nadi reads the same files as Pi. So what you write for Pi works here too, and the other way round. Pi's own documentation tells all about each file; the system prompt gives its path.

## Starter bot packs

The **Skills** pack (pre-checked on fresh setup) includes **Skill Curator** and **Skill Finder** to discover, vet, organize, route, and maintain skills in `~/.agents/skills/`. The **Developer** pack includes Dev Coordinator (with `team` workers and delegation to its team), a read-only Scout, Researcher (shared with Marketing), Builder, and a read-only Reviewer. Give Dev Coordinator, Scout, Builder, and Reviewer access to the same project folder for discovery and review handoffs. Scout and Reviewer cannot edit files, run commands, or open sessions with their starter tool selections, though their read tools are not confined to that project folder. **Marketing** includes Marketing Lead, Researcher and Writer; installing Developer and Marketing together or in either order reuses the same starter Researcher without duplicating it or replacing a personal bot. **Home** includes Coach and Watcher. Skill Finder, Researcher and Watcher need the browser configured separately (Skill Finder can also fetch repositories via `bash`). Installing a pack does not start routines, open the browser or pick models. Starter bots other than Scout and Reviewer can use `schedule` to add, list, and cancel scheduled messages in their own chat. Watcher confirms the frequency with you before scheduling its own checks. Find them under Scheduled messages (labeled **Routines** in a bot chat). For its replies as phone alerts, enable Nadi push notifications on the device; a completed check with no match can also generate a normal completion notice.

For clients building a setup flow, both calls require the signed-in, unscoped owner. The `POST` also needs `X-Nadi: 1` (`X-Pocket: 1` also works).

- `GET /api/bot-packs` → `200 { packs: [{ id, name, defaultSelected, requiresBrowser, bots: [{ name, requiresBrowser, nameExists, fileExists }] }] }`. `nameExists` includes existing and retired bots and discoverable agent-file names. `fileExists` means the starter filename is occupied or still claimed by a bot.
- `POST /api/bot-packs` installs only the selected IDs in `packs`; duplicate IDs count once. Workers are installed and activated before their lead. Setup passes `placement: "host"` for a managed workspace per bot, or `placement: "docker"` for the Computer after a Linux Docker reachability check. See the [setup contract](../maintaining/onboarding.md#5-set-up-om-packs-optional) for the request and placement rules. Without `placement`, the legacy default is the Computer. Older callers can instead pass `folder` to put the new bots in one existing Host directory. Don't send `folder` and `placement` together. Installing a pack doesn't move existing bots or change Om's placement.
- The response is `200 { installed: [<bot name>], skipped: [{ name, reason }] }`. A case-insensitive name collision (including a retired bot) skips with `"name"`; an occupied filename skips with `"file"`. A lead that needs missing, paused, or non-pack workers skips with `{ name, reason: "dependency", workers: [<worker name>] }`. No existing bot or file is replaced. Files are created in the first agent-file folder (`~/.agents/agents/`); the filesystem must support hard links. Invalid inputs return `400` (a missing Host folder returns `404`); agent-file or bot-loading failures return `409` and may leave previously created files in place. Retry to activate matching starter files without rewriting them; if activation still fails, the response remains `409`.

For [setup](../maintaining/onboarding.md), include `"setupOm": true` and a placement ("host" or "docker"), even with an empty pack list. Nadi seeds or updates its managed Om file without replacing an owner-authored file or symlink. Om delegates by default and can run commands and edit files directly. Setup installs Assistant with shell access for everyday tasks, unless the name or file is already taken. To undo a pack install, retire the new bots or remove just their agent files; chats are kept.

## Instructions for one session

Use ⋯ → **Instructions**, or `/instructions use pnpm, not npm`.

- Pi gets the instructions with each message in that session, after the rest of the system prompt.
- All the people in the session see them.
- Nadi stores them with the session, so they stay after restarts. A fork starts with its parent's instructions.

Use them for rules that belong to one piece of work. A tool cannot set them: tell the person what to put there.

## AGENTS.md: rules for a project, or for all sessions

Nadi loads context files as Pi does:

- `~/.pi/agent/AGENTS.md`: for each session, in any folder.
- `AGENTS.md` (or `CLAUDE.md`) in the session's folder, and in each folder above it.

Pi's `configuration.md` gives the full list of names, with `AGENTS.override.md`. Nadi reads the files again at most 30 seconds after they change. The next request has them.

Keep the files short and true. They go with each request, and a rule that Pi cannot obey is worse than no rule.

## Computer bot workspaces

On native Linux rootful Docker (when the Host user is UID 1000) and local Windows/macOS Docker Desktop in Linux containers mode (macOS real-machine File Sharing unverified), Nadi automatically prepares `~/Nadi/computer/` (`bots/` and `shared/`) and mounts it read-write at `/nadi` in the Computer. New Computer bot chats and fresh delegations use `/nadi/bots/<bot>`, backed by `~/Nadi/computer/bots/<bot>` on the Host. Host bots use `~/Nadi/bots/<bot>` by default. These are separate workspaces, not an access boundary: a Host bot can open the Computer's files under `~/Nadi/computer/` if the OS user running Nadi can read them. See [what Nadi protects](../../SECURITY.md#what-nadi-protects-and-what-it-does-not). To use another directory under `/nadi`, set `nadiFolder: /nadi/<folder>` in the agent file, at the top level or in `nadi:`. Nadi also reads existing `noidFolder` and `noid:` settings; an explicit canonical null does not fall back to them. It must not overlap another bot’s workspace, `/nadi/shared`, or `/nadi/bots` itself. Retired `/mnt/agents-workspaces/...` paths are refused and never fall back to Host execution.

On first use, Nadi copies files from the bot’s old volume folder without replacing existing files or deleting originals. It skips links, special files, and conventional credential names (including `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `.ssh` and private `id_*` keys). This is name-based filtering, not secret detection. The owner gets a notice and `.cache/nadi/imported-from-computer` records the date, source and count of conflicts. If an existing marker names a different source, Nadi warns and leaves the marker and files alone. The shared folder imports `/home/nadi/shared` into `/nadi/shared` (`~/Nadi/computer/shared`) independently, excluding top-level `downloads/`. That folder stays at `/home/nadi/shared/downloads` in the Computer volume; see [Browser](../how-nadi-works.md#browser) for where new downloads go. Until that import succeeds, bots use `/home/nadi/shared`; a failure is reported without blocking chats or uploads. New workspace attachments go in `.cache/uploads/`; there is no automatic cleanup.

If the managed `/nadi` mount is unavailable (for example host UID ≠ 1000 on Linux, an older container not yet recreated, or unwritable permissions), Nadi warns the owner and starts new work in `/home/nadi/bots/<bot>` in the Computer volume instead. If Docker Desktop denies File Sharing for `~/Nadi/computer`, Nadi refuses Computer startup (or keeps the previous container on Recreate) with an error telling you to share `~/Nadi/computer` in Docker Desktop and try again. Existing chats keep their stored working directories and attachments. Optional custom Host folders in **Settings → Computer → Folders** remain available on native Linux rootful Docker only (outside `~/Nadi`).

### Optional Docker app bridge

By default, Nadi does not select a Docker network for Computer app ports. If you have provisioned a private internal Docker bridge, set `NADI_COMPUTER_APP_NETWORK` to its exact name in the server environment before starting Nadi. Nadi verifies the bridge before attaching a new Computer; setting the name does not provision the network, publish ports, or change existing Docker attachments. To apply the setting to an existing Computer, use **Settings → Computer → Recreate computer**. See [Run and access Computer apps](../ops/computer-apps.md) for private HTTPS access and how to enable **Settings → Extensions → Apps**.

### Moving a bot between the Computer and Host

Edit bot → Manage → **Move to Host** (or **Move to Computer**) moves an ordinary bot in place: its original session, its fresh sessions (archived ones too), their subagents and named children bound to it keep their IDs and history, and their folders switch between separate managed roots (`~/Nadi/bots/<bot>` on Host and `/nadi/bots/<bot>` backed by `~/Nadi/computer/bots/<bot>` on the Computer). Regular non-secret files are copied without overwriting existing destination files, skipping links and credential names, while keeping originals intact on the previous side. Main Nadi keeps its own cutover.

- **Preview first.** The sheet lists what moves, what the bot gains and loses, and the agent file's new `nadiFolder`. It refuses, naming the session, while anything would not round-trip: a folder in the Computer volume or retired `/mnt/agents-workspaces`, a session outside the bot's workspace, a non-default folder outside `~/Nadi/bots/<bot>` / `/nadi/bots/<bot>`, new sessions that would start in another folder, a missing `/nadi` mount, a link or `shared`, an overlapping workspace, or a session with running or queued work (the move itself checks this again).
- **On Host, commands run unsandboxed as your user.** Tick the routines, webhooks, bot messages and delegations to pause while it is there; they wait (routines, including **Run now** and the `routine` tool, which say to Resume first), are refused (webhooks answer 503, senders see the reason) and come back when you move it back or press Resume. Group rounds and results of work the bot asked others for are not paused and can still start turns on Host.
- **Recovery.** Move back is the inverse. If the agent file could not be written after the move, or names another folder (a Computer override or the default workspace that differs from the bot's), the sheet offers **Finish move**, which writes only the file at the revision it shows and stops if the file changed. Before the first live move, stop Nadi and copy `~/.noid` **and the bot's agent file** outside the agent folders; restoring that copy is the last resort and discards later history.
- **Limits.** A subagent's input caught between its parent and its inbox during the move can run once on the old side. History keeps the old absolute paths. Subagents do not get the desktop extension back after a round trip. A bot made on Host gets desktop tools only after you enable Desktop in Tools. A webhook post while paused is refused, not queued. A routine, webhook or bot message already past its checks when you confirm can still start one turn on Host. If the bind is later lost, new sessions of a Computer bot fall back to the volume with the usual owner warning. Tools, MCP and Codemode choices are never changed by a move.

A code-only revert to a version before Computer workspaces does not delete data, but chats created in the new workspaces will fail to run Computer tools there. Restore the workspace-aware code to recover those chats, or start a new chat on the restored version.

## Skills: procedures that Pi follows on request

A skill is a folder with a `SKILL.md`: a name and a description at the top, and the steps below. Its name and description go into the system prompt. Pi reads the rest when a task matches it, or when a person sends `/skill:name what to do`.

Put a skill in one of these folders:

- `~/.pi/agent/skills/<name>/` or `~/.agents/skills/<name>/`, for each session.
- A project's `.pi/skills/` or `.agents/skills/`, for the sessions in that project. A project's `.agents/skills/` counts in the session's folder, and in each folder above it, up to the repository's root.
- More folders that Pi's settings add.

When two skills have the same name, the project's skill wins. See Pi's `skills.md`. As for `AGENTS.md`, Nadi reads skills again within 30 seconds.

### Project trust

A project's `.agents/skills/` load only in a project that Pi trusts.

- When a session's project has such skills and nobody decided about the project, Nadi asks its owner above the message box.
- `/trust`, or ⋯ → **Project trust**, shows the answer and changes it.
- The answer goes where Pi's CLI keeps its own (`~/.pi/agent/trust.json`). So each app uses what was decided in the other. In the CLI, trust also loads the project's `.pi` settings, extensions, and packages.
- `"defaultProjectTrust": "always"` (or `"never"`) in `~/.pi/agent/settings.json` answers for each project that nobody decided about.
- The CLI also asks before a project's `.pi/skills/`. Nadi loads those until you answer "Don't trust", or until `defaultProjectTrust` is `"never"`. Then it leaves them out too.
- **Not now** (×) puts the question off in that tab.

## Prompt templates: saved messages with blanks

A Markdown file in `~/.pi/agent/prompts/`, or in a project's `.pi/prompts/` (unless Pi was told not to trust the project), becomes a slash command with its name: `review.md` is `/review`. `$1`, `$2`, … take the words after the command, and `$@` takes all of them. See Pi's `prompt-templates.md`.

Use a template for a message that people send often. Use a skill for steps that Pi must know how to do.

## Models and providers

People sign in to providers in Settings → **Providers**, and pick a model for each session with the model chip in the message box. Nadi uses Pi's sign-ins (`~/.pi/agent/auth.json`) and Pi's list of models. To add a model or a provider that Pi does not know, follow Pi's `models.md` and `custom-provider.md`.

Models are the person's choice, never Pi's:

- A subagent runs on its session's model, unless the owner allows other models under **Models for subagents**, at the top of the Providers sheet. By default, there are none.
- Om and the other bots give a session a model only when their person named it.

Instructions, skills, and `AGENTS.md` cannot change this. Tell the person where the setting is instead.

### Several bots at once

**Settings → Bots & permissions → Bots** lists every active bot, Om included. Tick the bots to change, then pick a model, Thinking and Fast with the model chip in the bar, a Proactivity level beside it, or **Include Samskara automatically** and **Can delegate to** under **More**. Where the ticked bots differ, the control reads **Mixed** until you set it. A row's own model chip changes only that bot. Every change waits for the page's **Save**, which sends them together. Each bot is saved on its own, so a bot that fails keeps its change on the page with the reason, and the others are saved.

- A model change also moves each bot's main chat to the new model. Its other open chats keep theirs until you reload them.
- Fast sets the speed that new chats start with. **Use default model**, Thinking's **Use default** and **Use default speed** put the ticked bots back on the default, so they follow it when it changes. Om's speed, model and thinking belong to Om's own chat, which has no default: Om keeps its own, and with Om alone ticked these are not offered. Om's new chats start on Om's model; if that model is unavailable, they refuse and name it.
- **Can delegate to** offers **Nobody**, **Selected** and **All**, as in **Edit bot → Delegation**. **Selected** edits the lists from here: a recipient is lit when every ticked bot has it and half lit when only some do, and a tap adds it to, or removes it from, every ticked bot (never a bot itself) while their other recipients stay. Tapping **Selected** changes nothing until you tap a recipient; a bot on **All** or **Nobody** then gets a list with that one. **All** or **Nobody** replaces a bot's chosen list.
- A field a bot cannot take shows the reason on its row, and changes for several bots leave that bot out.

## Models per function

Only the owner can save global defaults in **Settings → Models → Task models** (title, summary) and **Images** (vision); each page has one Save. Model fields take an exact `provider/modelId`; clear a field to use the bot's own model. Summary reasoning (compaction thinking) is optional and adjusts to what the chosen model supports. If the chosen summary (compaction) model cannot write a summary, Nadi uses the bot's model and notifies the owner. This does not change when compaction runs.

For a bot, override any of the defaults in the agent file's `nadi:` map:

```yaml
nadi:
    {
        compactionModel: provider/small-model,
        compactionThinking: low,
        visionModel: provider/vision-model,
        visionMode: describe,
    }
```

Use the exact keys `compactionModel`, `compactionThinking`, `visionModel`, and `visionMode`. A missing field uses Settings; an invalid value is ignored with an owner notice. These choices are read when needed and do not change the session's main model.

If no vision mode is saved and the bot has no override, **Settings → Models → Images** shows **Describe**, but Nadi does not request automatic captions for attachments. A supported image goes directly to an image-capable chat model; a text-only model gets the file path. To request captions for one bot, set `visionMode: describe` in its agent file as shown above.

With **Describe** configured, Nadi sends images the owner attaches or pastes to the vision model for a short description. **On-demand** sends only a note with the saved path, so the bot can call `vision_analyze` with a specific question. The tool works on Host and Computer and is available in On-demand without a separate tool-group grant when the Vision extension is on, the bot can read files, and `excludeTools` does not exclude it. On Host, it also requires a private owner turn, and reads images outside the bot's folder only in the owner's own private turns (never Nadi's data folder, `.env*` or `auth.json`). It uses the vision model only when the same provider serves the bot's model, unless the bot sets its own vision model; otherwise it uses the bot's model if it reads images, or says why it cannot. If the tool isn't usable, Nadi tries to describe the image or says inspection is unavailable. **Native** sends attached images directly to the bot's model if it accepts images.

In every mode, tool results with images go directly to the bot's model if it accepts images, or to the vision model for a description otherwise. The chat keeps the original attachment. Vision calls count as session spend; choose a provider you trust with the images it receives.

## Image generation

1. In **Settings → Providers**, sign in to OpenAI Codex with your ChatGPT subscription, connect OpenAI or OpenRouter, or configure an OpenAI-compatible provider with its base URL (such as `https://example.com/v1`) and key. Keep provider keys out of bot files and chats.
2. In **Settings → Models → Images**, choose an **Image generation model** and Save. The list is grouped by provider. **Off** hides the tool from bots; there is no fallback. Custom providers offer image models reported by `/models`, including IDs that clearly name a dedicated image model when output metadata is absent. Those IDs also work in `models.json` when discovery is off.
3. Pick `image` in **Edit bot → Tools** for each bot that may spend your quota, or apply **Everything installed** or the starter **Dev** or **Assistant** template. Default working tools and **Auto-equip** don't grant it. It works in owner chats, groups, routines, webhooks, delegated turns and subagents, but not when the requester is a guest.
4. Ask the bot to create an image, attach photos to edit, or ask it to change its last image. Edits can use up to 16 PNG, JPEG or WebP references, at most 15 MiB each and 128 MiB combined. The original result is saved in the bot's folder and displayed inline; tap it for the full image. If a folder moves, keep the generated files in the original workspace to preserve chat previews and edits.

Ask for square, landscape or portrait and low, medium or high quality if needed. OpenRouter uses the model's default quality; xAI and Together use different edit protocols. Nadi never automatically repeats a paid request. A stop, timeout or lost connection can leave the result unknown while the provider still charges. Existing spend limits still apply to usage Nadi can measure; where a provider doesn't report a price, check spend with that provider.

## Transcription

In **Settings → Models → Voice → Speech to text**, enter the **Service URL** and save. Leave the field blank to keep transcription off. Select **Test** to send one second of silence. A successful test shows the model name and response time; it does not check speech recognition accuracy.

Speech to text goes to one OpenAI-compatible service, `{base URL}/audio/transcriptions`. With no base URL set, transcription is off and every call answers "Transcription is off: set a backend in Settings" without any request; the local service on `http://127.0.0.1:8786/v1` is only the value Settings suggests (`hello.server.transcription.suggestedBaseUrl`). These owner-only settings configure it (`POST /api/settings`, one key or several together; an empty string restores the default):

| Key                       | Value                                                                            | Default                                                                              |
| ------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `transcriptionBaseUrl`    | HTTPS or loopback HTTP base URL; Nadi appends `/audio/transcriptions`            | not configured (Off)                                                                 |
| `transcriptionModel`      | the service's model name                                                         | `cohere-transcribe-2.0-nano` (also `parakeet-tdt-0.6b-v3`, `whisper-large-v3-turbo`) |
| `transcriptionKeyEnv`     | the _name_ of a server environment variable that holds an API key, never the key | none                                                                                 |
| `transcriptionLanguage`   | `auto`, or a code such as `es` or `en`                                           | `auto`                                                                               |
| `transcriptionPrompt`     | words to recognise, up to 400 characters                                         | none                                                                                 |
| `transcriptionTimeoutSec` | 5 to 300                                                                         | 60                                                                                   |

The effective values are in `hello.server.transcription` for the owner. There is no fallback: a service that is down, slow or missing its key variable gives a visible error, never another provider. Errors use fixed wording chosen by the service's status and error code (`model_not_found`, `timeout`, `busy`, `too_large`); the service's own text is never passed on, since it can quote the audio or the key. Redirects are refused. The `transcribe` tool reads files up to 20 MB (a scope cut, shared with vision); a larger one is reported as too large.

For the mic (owner only; others get a 404), `POST /api/x/nadi-transcription/transcribe` takes `{ audio: <base64>, mime: "audio/webm;codecs=opus", model?, language? }` (a JSON body holds up to 1 MB, about four minutes of Opus at 24 kbps) and answers `{ text, model, ms, heard }`; `heard` is false when nothing was recognised. `POST /api/x/nadi-transcription/test` (optional `model`) sends a second of silence and answers `{ ok: true, model, ms }` or `{ ok: false, error }`. A failed request answers 502 with the reason as `error`. Both need the `X-Pocket` header.

## Read aloud

Pick a speech model from any connected provider (such as OpenAI or an OpenAI-compatible endpoint advertising `/v1/audio/speech` in `/v1/models`) in **Settings → Models → Voice**. Nadi reuses that provider's URL and credentials from **Settings → Providers** and requires `ffmpeg` on the server to encode playback segments (Settings warns if `ffmpeg` is missing). Leave it **Off** to hide the reply button.

| Key           | Value                                                                        | Default |
| ------------- | ---------------------------------------------------------------------------- | ------- |
| `ttsModel`    | `provider/modelId` from a connected provider (e.g. `openai/gpt-4o-mini-tts`) | Off     |
| `ttsVoice`    | voice name sent to `/audio/speech`                                           | `alloy` |
| `ttsMaxChars` | per-request character cap, 100 to 5000 (e.g. 4096 for OpenAI, 200 for Groq)  | 4096    |
| `ttsBaseUrl`  | optional standalone `https` or loopback `http` URL (legacy fallback)         | none    |
| `ttsKeyEnv`   | optional env var name for standalone `ttsBaseUrl`, never the key             | none    |

Redirects are refused, one upstream synthesis runs at a time with bounded 429 retries and a 180 s cold-start deadline, and guests/scoped sign-ins are refused.

## Project model defaults for new sessions

Settings → **Default model** sets the owner's model and thinking level for the whole app. This always wins. To use project defaults, open that menu and choose **Clear owner default: use project defaults, then last picked**.

In the session folder's `.pi/settings.json`, set both `defaultProvider` and `defaultModel`. You can also set `defaultThinkingLevel`; without it, the level is `off`. For example:

```json
{
    "defaultProvider": "anthropic",
    "defaultModel": "claude-sonnet-4-5",
    "defaultThinkingLevel": "high"
}
```

Use a provider and model ID that Pi's list of models knows. Nadi limits thinking to the levels that the model has. A project setting with only a thinking level does not change an owner default, or the last picked model and level.

Project defaults need trust:

- Each project with a `.pi/settings.json` can ask, also when it has no model keys. The same decision controls what Pi's terminal app loads.
- A project with only settings asks the owner above the message box. **Review**, or ⋯ → **Project trust**, explains the choice.
- Until the owner trusts the project, the usual order applies.
- After trust, only new sessions use project defaults: the open session does not change.
- No project setting can trust its own project. The decision is shared with Pi's terminal app. Nadi reads `defaultProjectTrust` only from Pi's global settings.

Without an owner default, the order is: a pin from a trusted project, the last picked model, Pi's global default, and then no model.

- Nadi reads the final folder after it makes a worktree, and fresh global defaults and trust policy, each time it makes a session.
- A worktree uses the files in that checkout, with the new files that it copied and that git does not ignore. It does not read its source folder separately.
- Bad JSON, a provider without a model (or a model without a provider), an unknown model, or a wrong thinking level in trusted settings stops the new session with an error. Nadi does not change silently to a different model.
- A known model without a sign-in stays selected, and its next request shows the sign-in failure.
- When Nadi cannot read Pi's global settings, it also stops a new session without an owner default, with a safe error: it must not guess the trust policy.

Existing sessions do not change when files or folders change. Imports, forks, subagents, and models that a person chose work as before.

- A model that the person named to a bot overrides project settings.
- A session that a bot starts without a named model uses the same order as each new session, with trusted projects, also when the owner trusts all projects.

### When a model's context is compacted

Nadi compacts a session's context with Pi's settings in `~/.pi/agent/settings.json`: `compaction.reserveTokens` (the room kept free; compaction starts above the model's context window minus it) and `compaction.keepRecentTokens`. `compaction.modelOverrides` gives one model its own values, keyed by `provider/modelId` (from Pi Pocket 0.25.0), for example to compact a model with a large window much earlier:

```json
{
    "compaction": {
        "modelOverrides": { "openai-codex/gpt-6.1-sol": { "reserveTokens": 350000 } }
    }
}
```

Other models keep the general values. With no `compaction.reserveTokens` in Pi's settings, Nadi gives each model its own reserve instead of Pi Durable's 16,384 (from Pi Pocket 0.28.1): room for the whole summary the model can write, up to 32,768 tokens and a quarter of its context window, never less than 16,384. Pi Durable writes a summary in at most 80% of the reserve, thinking included, so 13,107 tokens cut off a long session's cumulative summary, and every run after it failed. A model with a 200,000-token window now compacts somewhat earlier. Your own `reserveTokens` (general or per model) wins. An entry that Pi refuses (not a whole number, or a name with no provider) is left out, and the server log says so. Om's own compaction uses its model's values too. See Pi's `settings.md` for each setting.

**The owner's limits** (`limits` in `<dataDir>/config.json`, read and changed by the owner through `GET /api/settings/limits` and `POST /api/settings` with `{ "limits": { "<key>": value | null } }`; `null` goes back to the default. One `POST /api/settings` may carry several settings: all are checked first and saved in one write of `config.json`; if one is refused, nothing is saved and the reply's `field` names it. `subagentModels` is saved on its own) come before Pi's settings: `compactionReserveTokens`, `compactionKeepRecentTokens`, and `compactionBackgroundTokens` (0 or absent: Pi's settings, else automatic), then Pi's values, then Nadi's automatic ones. Automatic keeps 20,000 recent tokens, 40,000 from a 500k window and 60,000 from 1M. A limit is fitted to each model's window, so a configured tail and summary budget leave estimated room for the prompt and the next turn. The reserve stays within half the window. Very large single turns and provider limits can still prevent a successful compaction. A model whose window is unknown keeps the other values. The same table holds `mainBotCompactAt` (Om's threshold, `0` or any whole number from 1 to 2,000,000; stored in the older `noidCompactAt` key), `claudeCodeWindow` (context window for Claude Code models, `0` = automatic 400k for Opus/Sonnet and 200k for Haiku, or 150,000–1,000,000, capped by what Claude Code reports), the tool output cut (`toolOutputMaxBytes`, `toolOutputMaxLines`: 100 KB and 4,000 lines by default, for every tool, MCP's included, that sets no limit of its own; Pi's `read` keeps its own 50 KB pages), `codemodeTimeoutSeconds` (180), `codemodeInlineTokens` (1,000), and `toolSearchMatches` (2). The rest of the table bounds text the model reads or writes, in three groups the page names: gate scripts and webhooks, messages and instructions, and what the model reads (answers from other sessions, summaries, browser results, mentioned files, shell and background output, watch reports). Further rows cover command, goal and Antigravity task lengths, memory lessons, preloaded skills, image descriptions and answers, transcripts, eval views and reports, the bot list's last reply, title and fork summaries, and the list items a gate script gets. A value out of bounds is refused when saved and read as the default when found in the file. Each applies from the next use (the page says which), without a restart; lowering a write limit does not change what is already stored. A webhook delivery's claim lasts at least 60 seconds and always 30 seconds past the gate time, so lowering the gate time while a long gate runs can let a repeated delivery run it again.

Not configurable, on purpose: caps that protect the server or a protocol (request bodies, uploads, fetched and downloaded files, process output buffers, gate script size and the 64 KiB of event input to a gate); loop and count guards (delegation depth, relay and chain caps, posts and sessions per hour); the Samskara rule's 600 characters and 80-character index title (the bundled Samskara CLI refuses longer ones when it writes and reads, and its cards are shared with other tools); the short inputs of the classifier, vision and naming helpers; one-line labels and listings (titles, names, page-outline element labels, session-read tool and note lines); external-history pages, which are paged instead; and the excerpts of teammate handoffs in a summary, kept short so outside text carries little weight.

**The receiving model's window also bounds what is added to a request**, whatever the rows allow: a webhook post and gate context together, a routine's gate context, take at most 1.5 characters per token of the model's window each (300,000 characters on a 200,000-token model), while mentioned files use that ceiling as their total, with the Limits rows as further ceilings; the source of a summary, a title or a fork's return takes at most 2 characters per token of what its model's window leaves after the reply. What is cut says so; for summaries and wakes the start and end are kept. A mentioned text file is never cut: one that does not fit whole (the per-file row, what is left of the total, or the tenth mention) stays a plain `@path` mention and the message gets one line saying it was not attached and that Pi can read it (or that its read tool is off). The rows stay ceilings, and nothing stored is cut.

Limits reports the effective byte ceiling for a single tool result on each model; parallel calls share the model's estimated room, with at least 50 KiB each when the window can hold it. MCP keeps the beginning and end of oversized text and offers a copy of the redacted full result. A clipped result with a `tool-output:` reference can be read in pages using `read` with the reported byte offsets, or downloaded from that session by a person allowed to download its files. The ordinary `read` tool keeps its own 50 KiB / 2,000-line paging and is not cut by the owner's global cap; if even a native page exceeds the active model budget, the saved page includes the native continuation instructions.

**Nadi does not support these yet:** extra skill and prompt paths from each session folder's settings, and run policy per project (compaction, retries, stream timeouts, steering, and follow-up mode). The usual project folders for skills and prompts still work.

## Other switches

These are in the app, not in files. Tell the person where they are. Do not change them in another way.

- **Done when** (`/until npm test`): Pi continues until a check passes.
- **Scheduled messages** (`/schedule in 2h check the deploy`): a message to Pi later, or again and again. Pi has a `schedule` tool for its own messages.
- **Extensions** (Settings → Tools & skills → Extensions, for the owner): turn on or off the browser, subagents, codemode, Lancet Guard, a drop-in, and the rest, for all sessions.
- **Lancet Guard and approvals** (Settings → Extensions turns the guard on; Settings → **Bots & permissions** holds the rule): when the guard is on, risky commands wait for a person to allow them. "Guests need another person's approval" makes that person another than the guest who asked.

See [features.md](features.md) for each of them.

## When this is not enough

To give Pi a new tool, add a rule to its prompt that depends on the session's state, or check its tool calls, write an extension: [extensions.md](../extensions.md). An extension can also add a page, a rail button, or a route to the app ([Adding to the app](../extensions/web/app.md)).

## MCP Servers in Settings

The built-in **MCP Servers** extension is on by default (the owner can turn it off in **Settings → Extensions**). As the owner, open **Settings → Tools & skills → MCP servers**. Guests and viewers cannot load the sheet or call its API.

Choose **Add server**, give the server a name and its Streamable HTTP endpoint URL, and **Save**. Names use letters, digits, `_` and `-`; `a-b` and `a_b` cannot coexist. A name is fixed when saved. Use **Edit** to change the endpoint, enable or disable a server, or remove it. Saving and removing a server never contact the endpoint, even to cancel or close an active call. **Connect** initializes the protocol and saves a bounded catalog, then shows a timestamped count or a safe failure category. Connect does not call a tool. No stdio, legacy SSE, OAuth, custom browser headers, or credentials in URLs are supported.

The URL must be HTTPS unless an operator has granted that exact HTTP endpoint. Query strings and fragments are not accepted. Discovery has a default 60-second deadline, limits each received message and response body to 256 KiB, and makes at most eight POSTs per Connect (including initialization for a new session). Redirects are refused; standalone and resume GET streams are off. When a session expires, Connect again to create a fresh session. Upstream text, headers, and challenges are not included in the displayed status.

Settings and the sanitized catalog live in the same SQLite database. Each server retains at most 128 tools and 256 KiB of sanitized metadata, with a 16 KiB limit per tool schema. Connect reports the peer's discovery count; the tool picker shows the retained selection when those limits are reached. Editing a server clears its catalog; Connect again after saving. Turning the extension off removes its tools and stops discovery and execution without clearing settings or the catalog. Nadi registers persisted tools at startup without connecting: the first authorized call opens a session. Execution allows four concurrent calls per server with a 1 MiB HTTP response limit, uses the server's timeout, and closes idle local connections after five minutes. A timed-out or interrupted call may already have had an effect; Nadi does not retry it automatically.

### Grant tools to a bot

Tools are denied unless the bot has an explicit grant. In **Edit bot → Tools**, choose a server family and switch discovered tools on or off. Use **Advanced → MCP grants** for server names or patterns, separated by commas or new lines. The sheet's **Save** writes the edited grants. In the file, add `mcp:` with whole server names or `server:tool-glob` entries (`*` matches any text in the original tool name):

```yaml
mcp: [analytics:report-*, search, "!search:delete-index"]
```

`!server:exact-tool` always excludes that tool, even under a whole-server or wildcard grant. Quote the entry in YAML. Switching off a tool covered by a standing grant records an exclusion; the exclusion stays saved even when the tool is missing from discovery. Use `mcp: []` for no grants. A grant applies to the bot's own sessions and the owner's private forks of them, not linked sessions or subagents. Fresh sessions the owner starts follow the bot's current grants. The `tools:` list still chooses local tools; include `codemode` there to use MCP tools exposed only through Codemode.

In **MCP Servers → Edit**, set the description, timeout, default exposure and optional tool overrides. The default exposure is `codemode`: tools are callable in scripts, not in the model's direct tool list. `direct` offers the tool immediately, `deferred` lets the bot find it with `tool_search`, and `hidden` omits it. An exact tool override wins over the first matching `*` pattern, then the server default applies. If Codemode is off, its tools do not become direct tools. **Ask before each call** is off unless explicitly enabled for that server.

### Check access in a room

Open **Capabilities in this room** from a Group’s options, or from **Edit bot → Tools → Advanced → Why isn't this available?** in a private chat. The summary shows how the selected bot can use each capability there and links to the existing settings. In private owner turns, `tool_search` can also explain why a known capability is unavailable without loading it.

### Operator-only private endpoints

Set `NADI_MCP_ALLOWED_HOSTS` in the **Nadi server process environment before startup**. Its value is a JSON array of objects. Each object must have exactly one `url` and one `address`, with an optional `bearerEnv`. For example, in a server launch environment:

```sh
NADI_MCP_ALLOWED_HOSTS='[{"url":"http://127.0.0.1:8080/mcp","address":"127.0.0.1"}]'
```

- `url` is the complete endpoint (scheme, host, port and path), matched after URL normalization. An explicitly listed `http://` URL grants plaintext to **only** that endpoint. A different path, port, or scheme requires a separate entry. No wildcards, ranges, fragments, query strings, or userinfo.
- `address` is one literal IPv4 or IPv6 address, without brackets or a zone for IPv6. The permitted ranges are loopback, RFC 1918, `100.64.0.0/10` and IPv6 unique-local. Link-local and known metadata addresses remain blocked. Every DNS answer must match the provisioned address; mixed answers fail. TLS certificate verification still applies on HTTPS.
- For an explicitly bound **HTTPS** endpoint only, `bearerEnv` names a server environment variable containing its bearer token (uppercase letters, digits and underscores; starts with a letter or underscore). A missing token reports an authentication failure without sending a request. The token is never part of the settings or discovery records. Do not put credentials into URL paths or allowlist values.
- At most 32 bindings are allowed. An invalid entry or duplicate URL makes the configuration fail closed rather than applying a partial list. An unset variable means no private destinations are granted. This is deployment configuration, not a browser, bot or agent-file setting. Only provision destinations you trust: the grant lets the Nadi process initiate network requests to the specified service.
