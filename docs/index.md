# Nadi's documentation

**Nadi** is the app that runs Pi sessions and bots. **Om** is the default name of its main bot; an existing installation may use another name. These pages are for people and agents who configure Nadi, write extensions, or change the app. Pi's system prompt gives their full paths.

## Where things are

- **The code** is in the folder above this one (`web/`, `src/`, `docs/`, `test/`). It runs directly from these files: there is no build.
- **The data** is in the folder shown as **Data** by the launcher. Both the launcher and the direct server use `--data`, then `NADI_DIR`, `NOID_DIR`, `PI_POCKET_DIR`, then the existing default store or `~/.nadi/` on a fresh install. `<dataDir>` in these guides means your selected data folder.
    - `config.json` has the people, roles, tokens, invites, and settings.
    - `pocket.sqlite` has all sessions.
    - `extensions/` has the owner's drop-in extensions.
    - `themes/` has the owner's themes.
    - Change the data through the app, never in these files: the server keeps them in memory, and writes over them. There are two exceptions: `extensions/`, where drop-ins go ([extensions.md](extensions.md)), and `themes/`, where themes go ([extensions/web/themes.md](extensions/web/themes.md)).
- **Pi's own files** are in `~/.pi/agent/`: sign-ins, models, settings, `AGENTS.md`, skills, and prompt templates. Nadi uses them as Pi does. It only reads Pi's sessions (`sessions/`), so that the owner can continue one here.

## Pick the lightest change

Each step goes further than the step before it, and needs more care. Use the first one that does the job.

| To change                                                          | Use                                                                          | Read                                                 |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ---------------------------------------------------- |
| How Pi works in one session                                        | The session's instructions (the ⋯ menu → Instructions)                       | [customizing.md](product/customizing.md)             |
| How Pi works in a project, or everywhere                           | An `AGENTS.md` in the project, or Pi's own in `~/.pi/agent/`                 | [customizing.md](product/customizing.md)             |
| A procedure that Pi follows on request                             | A skill, or a prompt template: both become slash commands                    | [customizing.md](product/customizing.md)             |
| What Pi can do: a new tool, a rule in its prompt, a check on calls | A drop-in extension in `<dataDir>/extensions/`, which the owner turns on     | [extensions.md](extensions.md)                       |
| What the app shows: a page, a rail button, a route of your own     | The same drop-in, with a web part                                            | [extensions/web/app.md](extensions/web/app.md)       |
| How the app looks and is laid out                                  | A theme: a folder of CSS in `<dataDir>/themes/`, from Appearance → Duplicate | [extensions/web/themes.md](extensions/web/themes.md) |
| Nadi itself: its screens, its server, a built-in extension         | Its code, while it runs                                                      | [self-editing.md](maintaining/self-editing.md)       |

A drop-in extension stays when Nadi updates, and the owner can turn it off in the app. A change to Nadi's code is for each person who uses this copy, and can break it for all of them.

## The documents

- [README](../README.md#quick-start): ZIP install and first-run setup.
- [DEPENDENCIES.md](../DEPENDENCIES.md): system requirements, phone access, start at login, backups and updates.
- [how-nadi-works.md](how-nadi-works.md): diagrams of what runs where, who can touch what, and which parts are yours. Read it first to understand Nadi.
- [customizing.md](product/customizing.md): how to change how Pi works, without code.
- [extensions.md](extensions.md): how to write extensions: tools, prompt sections, hooks, and pages, buttons, and routes in the app. It is an index: read it, then the guides in [extensions/](extensions/) that your task needs.
    - The members of `host`, `web`, and `nadi` are in [extensions/reference/](extensions/reference/host.md).
    - The exact types are in [types/nadi.d.ts](../types/nadi.d.ts).
    - Working examples are in [examples/](examples/).
- [extensions/web/themes.md](extensions/web/themes.md): how to make a theme, which changes how the app looks and is laid out. Every token and part is in [extensions/reference/theme-surface.md](extensions/reference/theme-surface.md).
- [extensions/policies/](extensions/policies/index.md): the rules for extensions and changes to Nadi: what belongs in core, the public API and how it changes, the security model for authors, and the gallery's review.
- [systemd.md](systemd.md): how to run Nadi as a persistent user service on Linux.
- [remote-desktop-noca.md](ops/remote-desktop-noca.md): how to connect standalone NVIDIA/NOCA remote desktop controllers (Windows, macOS, or Linux) to Nadi via an OpenAPI-to-MCP gateway.
- [releases/v0.17.2.md](releases/v0.17.2.md): patch release notes for `v0.17.2` (Bot Home Shelf, Infinite sessions, Computer rebuild idle detection, and Camofox startup reliability).
- [releases/v0.17.1.md](releases/v0.17.1.md): patch release notes for `v0.17.1` (per-topic proactivity cooldown and delegation display parent).
- [releases/v0.17.0.md](releases/v0.17.0.md): release notes and post-update setup review prompt for `v0.17.0` (version-by-version upgrade prompts live in `prompts/nadi/upgrade-*.md`).
- [claude-code.md](design/claude-code.md): what a request costs when Claude runs through Claude Code: what is sent and kept, how to read its usage in the log, and what only Anthropic's meter decides.
- [self-editing.md](maintaining/self-editing.md): how to change Nadi's code while it runs, check the change, and undo a change that breaks it.
- [map.md](maintaining/map.md): where each part of the code is, and how to add the usual things.
- [onboarding.md](maintaining/onboarding.md): the server contract for first-run setup and starting it again from Settings.
- [architecture.md](maintaining/architecture.md): how the parts depend on each other, and the orders that they need.
- [features-overview.md](product/features-overview.md): complete, condensed map of every feature Nadi ships.
- [features.md](product/features.md): detailed per-feature behavior reference.
- [../SECURITY.md](../SECURITY.md): what Nadi protects, and what it does not.

## Contributing

For a change to this repository, start with [Contributing](../CONTRIBUTING.md) and [self-editing.md](maintaining/self-editing.md). If an extension can do the job, try [the first extension guide](extensions/writing/first-extension.md) on an isolated copy before proposing changes to core.

## Before you change anything

- **Ask first.** A change to Nadi reaches each person who uses it, at once. Say what you will change and why. Then wait for a yes, unless the person asked for exactly that change.
- **Do not test on the live data.** Check a change on a copy of Nadi with its own data folder ([self-editing.md](maintaining/self-editing.md#check-it-on-a-copy)), not on the server that people use.
- **Do not restart while your own tool call runs**, and do not restart without asking. Tell the person to use Settings → Restart server.
- **Do not commit, push, or publish** unless the person asks.
