<div align="center">

<img src="web/icon.svg" alt="Nadi" width="112" height="112">

# Nadi

**A hub of AI bots you talk to from your phone. Om leads the team, and everything runs on your own machine.**

_Built on [Pi](https://pi.dev) and [Pi Durable](https://earendil.com/posts/pi-durable/) by Earendil, and forked from [Noid](https://github.com/noid-one/noid-bot) (by noid-one) and [Pi Pocket](https://github.com/TannerMidd/pi-pocket) (by Tanner Middleton). Independent project, not affiliated with Earendil._

<p>
<a href="LICENSE"><img alt="License: AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg"></a>
<img alt="Node 22.19 or newer" src="https://img.shields.io/badge/node-%E2%89%A5%2022.19-339933.svg?logo=node.js&logoColor=white">
<img alt="Status: alpha" src="https://img.shields.io/badge/status-alpha-orange.svg">
<a href="CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg"></a>
<a href="https://earendil.com/posts/pi-durable/"><img alt="Built on Pi Durable" src="https://img.shields.io/badge/built%20on-Pi%20Durable-8a63d2.svg"></a>
</p>

[Quick start](#quick-start) · [First-run setup](#first-run-setup) · [Tour](#tour) · [Features](#features) · [Phone access](#use-nadi-on-your-phone) · [Docs](docs/index.md) · [Security](SECURITY.md)

<img src="docs/screenshots/hero.png" alt="Nadi on a desktop and a phone, in the violet look. On the desktop, the unified Bots sidebar shows Om at the top, starter pack folders (Skills with Skill Curator and Skill Finder, Developer with Dev Coordinator, Builder and Reviewer, plus Marketing and Home) and the Release check group beside Om's morning summary. On the phone, Builder's conversation shows a finished dependency bump: git log, package.json edit (+3 -3), passing tests and summary." width="100%">

</div>

## What Nadi is

Nadi gives you a team of bots. Each bot is a long-lived Pi agent with a name, a job, a face and its own conversation. **Om** is the main bot: defined by `~/.agents/agents/om.md`, it can either coordinate specialist bots or do hands-on work itself, start and follow sessions, and report back cleanly.

- 📱 **Phone first.** Streaming answers, tool calls folded into a timeline, push notifications and a home-screen app. The desktop layout is the same app on a wider screen.
- 🧰 **Bots with tools.** Bots read and edit files, run commands, browse, remember across sessions and call each other. Work is stored as it happens, so a restart in the middle of a run picks up where it left off.
- ✅ **Approvals.** When a step asks for your OK, a card shows the exact command, and you can answer from your phone.
- ⏰ **Routines and groups.** Give a bot a schedule ("every weekday 8:00"), or put several bots in one chat.
- 🖥️ **Two places to work.** _Host bots_ work in folders on your machine (`~/Nadi/bots/<name>/`). Bots on the optional _Computer_ share one Docker container with a desktop, browser and managed workspace bind (`~/Nadi/computer/` ↔ `/nadi`).
- 🧩 **Extensions and skills.** Add tools, pages, buttons and routes as drop-in files with no build step, plus curated starter packs and bundled skills out of the box.

## Quick start

Install a current security release of [Node.js](https://nodejs.org/download) (22.19 or newer) with npm. Use a Git checkout, or choose **Code → Download ZIP** for the revision you want and extract it to a folder you can keep. Run these commands from that folder:

| OS                 | Install           | Start                             |
| ------------------ | ----------------- | --------------------------------- |
| Linux / macOS      | `sh ./install.sh` | `npm start -- --access local`     |
| Windows PowerShell | `.\install.ps1`   | `npm.cmd start -- --access local` |

The installer runs `npm ci` and Doctor; you don't need a separate Pi installation. On Linux and macOS it doesn't start Nadi; on Windows it asks whether to register start at login (default No). Fix any blocking checks, then run the start command. On the machine running Nadi, open <http://127.0.0.1:8787> and [set up Om for a first reply](#first-run-setup). If you need a different port, pass `--port N` to the installer (for Doctor) and to the start command, and use that port in the URL.

You don't need Git to install from a ZIP, or Docker, Camofox, Tailscale or starter packs for the first local text reply. See [setup requirements and PowerShell notes](DEPENDENCIES.md#setup) for Host bot tools and what to do if PowerShell blocks the script. The installer tries to add the `nadi` command; pass `--no-link` to skip this. To recheck the setup, run `node bin/nadi.js doctor` from the same folder with the same port (add `--json` for machine-readable output).

**Alternative: install with Git.** The one-line installer defaults to `stable`, the newest `vX.Y.Z` tag. It stops if there is no release tag. To install a particular version, use its release ZIP when available; to try unreleased code, use a ZIP of the intended revision or [select the `main` channel](DEPENDENCIES.md#one-line-installer).

```bash
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/Heeervas/nadi/main/install.sh | sh
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/Heeervas/nadi/main/install.ps1 | iex
```

Then run `nadi --access local`. If the terminal can't find `nadi`, use the PATH line or the `node …` command the installer printed. For private HTTPS on a phone, see [Use Nadi on your phone](#use-nadi-on-your-phone).

**To ask your own agent to install it, paste this:**

> Use the Nadi ZIP I provide. Extract it to a permanent folder, follow this Quick start through Doctor and local launch, and leave the setup choices and provider sign-in to me.

**Updating?** Use the [Git or ZIP procedure](DEPENDENCIES.md#updating) for the installation you actually run. In both commands, substitute your current **Data** path and replace `8787` if your launcher or service uses a different port.

- Git checkout: `node bin/nadi.js update --data "<data-folder>" --port 8787`
- ZIP installation: `node bin/nadi.js update --from "<new ZIP or extracted folder>" --data "<data-folder>" --port 8787`

The Git updater handles a running managed service only if the checkout, data folder and port match. Stop any other instance yourself. For ZIP, stop Nadi and its writers first; the command prepares a new folder beside the old one and doesn't switch or restart your service. Read **Going back** in the [update guide](DEPENDENCIES.md#updating) before starting older code on data a newer build may have migrated.

While the launcher runs: **q** quit · **r** restart server · **a** change access · **o** open in browser · **s** show QR code. The sign-in link is the owner's key, so keep it private; `--rotate-token` replaces it.

> [!NOTE]
> **Heads up.** Host bots run tools and commands on your machine, as you. Risky steps can ask for your approval first, and you can enable the optional Lancet Guard for more checks. Start on a personal machine you trust, and invite only people you would trust at your keyboard. See [SECURITY.md](SECURITY.md) for what Nadi does and does not protect.

## First-run setup

On a fresh install, setup opens for the owner before Om has been used. For a first reply:

1. In **Connect a model**, use **Subscription** or **API key** to connect a provider. Pick an available **Default model** and click **Continue**. This saves the global default for new chats and seeds Om's unused original chat. You can leave **Function models (optional)** unchanged.
2. In **Where bots work**, select **Host** and click **Continue**, even if Docker is preselected. If setup says Om will move to Host at the next restart, restart Nadi before the first message. Click **Skip** on **Browser** and **Memory**.
3. In **Set up Om**, click **I'll create them later with Om** to skip optional starter packs (Setup still sets up Om and installs **Assistant**), then click **Continue**. Click **Skip** on **Phone**, then **Done**.
4. Open **Om** if it isn't already open. Send `Reply with OK`. Look for an answer from Om below your message. Doctor checks local prerequisites; it doesn't sign in to a provider or generate a reply.

<details>
<summary>What the six setup screens change</summary>

1. **Connect a model.** Setup saves the chosen model, reasoning level and optional Fast speed as the app default for new chats, and seeds Om's unused original chat from it. You can choose separate function models for session titles, compaction (summarizing long chats), vision and images. If you leave **Session titles** on **Same as default**, setup saves the model you chose here for titles; changing the app default later doesn't change that saved title model. See [model and provider settings](docs/product/customizing.md#models-and-providers) to change a chat's model, or [models per function](docs/product/customizing.md#models-per-function) to change a function model.
2. **Where bots work.** Choose **Host** or **Docker** (Nadi's **Computer**). Setup puts managed Host bots in `~/Nadi/bots/<name>/`, with `~/Nadi/shared/` for shared files. The Computer is a shared Linux container with its own home volume (`/home/nadi`), an automatic managed workspace bind at `~/Nadi/computer/` (`/nadi/bots/<name>` and `/nadi/shared`) when the [workspace requirements](docs/product/customizing.md#computer-bot-workspaces) are met. Extra Host folders require native Linux rootful Docker. `~/.nadi` is Nadi's internal data, not a work folder. Choose Om's placement before its first turn or extra chat. A move applies at the next server restart. Restart before working with Om.
3. **Browser.** Nadi uses Chromium by default. For Host bots, we recommend installing and enabling [Camofox](DEPENDENCIES.md#camofox-optional-host-browser). A browser running on the Host can reach its own `localhost`, network and internet. The Computer browser uses the container's network; your LAN or tailnet may still be reachable. The Computer includes both **Browser** (Chromium) and **Camofox** on its Desktop. Enabling the Camofox extension also selects it for eligible Computer bot chats, with no Host install. Don't sign in on the shared desktop with an account you need to keep private from Computer bots or shared-chat drivers. See [which browser each bot uses](docs/how-nadi-works.md#browser).
4. **Memory.** Choose bundled Samskara or Nadi's built-in memory.
5. **Set up Om.** Seeds `~/.agents/agents/om.md` as Om's single source of truth. Om delegates by default and handles quick tasks directly. Setup installs **Assistant** with shell access for everyday tasks. You can install curated starter packs (`Skills`, `Developer`, `Marketing`, `Home`) — each creates its own sidebar folder and ships with built-in skills. The included Scout and Reviewer are read-only.
6. **Phone.** Follow the Tailscale instructions or skip this step.

</details>

**Finish later** saves your place. The **Finish setup** reminder card opens the same step. If you dismiss the card, or want to go through setup again, use **Settings → Start setup again**. This resets the wizard, not your models, bots or other settings.

To decide where a bot should keep its files, ask it to use `/skill:workspace-organization` or read the [bot-home organization kit](skills/workspace-organization/references/bot-home.md). The kit is optional; setup does not create its layout.

## Tour

<p align="center"><img src="docs/screenshots/faces.png" alt="Sixteen bots in a grid, each a small robot with its own color and accessory: Orbit, Wren, Atlas, Fable, Juno, Cobalt, Pip, Marlow, Halo, Tango, Vesper, Kite, Opal, Rune, Mica and Zephyr, each with a one-line role." width="100%"></p>

Every bot gets a face, and a mood for what it is doing. A bot's color, robot style and accessory are yours to pick, or Nadi derives them from its name.

<table>
<tr>
<td width="62%"><img src="docs/screenshots/fix.png" alt="A session in the lumen project, named Fix reminders firing an hour late after daylight saving. The work is folded into a timeline: a thought, two files read, one edit (+4 -2) and a test run with 4 passing. Below it, the summary of the fix."></td>
<td width="38%" rowspan="2"><img src="docs/screenshots/phone-fix.png" alt="The same session on a phone: the timeline of reads, the edit and the test run, then the summary, with Discuss, Pin and Copy under it."></td>
</tr>
<tr>
<td><img src="docs/screenshots/builder.png" alt="Builder in the Developer starter pack folder, finishing a dependency bump in lumen: git log, package.json edit (+3 -3), passing test run and summary, beside the unified Bots sidebar with Skills, Developer, Marketing and Home folders plus the Release check group."></td>
</tr>
</table>

Pi's work folds into a short timeline you can open, with diffs and live output, while the sidebar keeps every starter pack folder, bot status and group one tap away.

<p align="center"><img src="docs/screenshots/group.png" alt="The Release check group thread with Builder, Reviewer and Writer answering in order inside one shared room alongside the foldered Bots sidebar." width="100%"></p>

In a **group thread**, send to the room, or type `@` and pick the bots you want to answer. Their replies appear in the same thread.

<p align="center"><img src="docs/screenshots/phone-home.png" alt="The Bots home screen on a phone: Om at the top, All/Bots/Groups filters, Skills and Developer folders expanded with Skill Curator, Skill Finder, Dev Coordinator, Builder and Reviewer, Marketing and Home folders, and the Release check group at the bottom." width="300"></p>

The Bots list is the phone's home: Om, starter folders, groups and each bot's latest line at a glance.

_(The screenshots come from a throwaway demo copy with a scripted model; every project and reply in them is synthetic.)_

<a id="features"></a>

## Main features

- **Bot teams, Om and starter packs.** **Om** (`~/.agents/agents/om.md`) delegates and does hands-on work; opt-in starter packs (**Skills**, **Developer**, **Marketing**, **Home**) ship curated bots, automatic sidebar folders and 10 built-in skills, and Markdown files in `~/.agents/agents/`, `~/.pi/agent/agents/` or `~/.claude/agents/` sync live.
- **Groups, tracked delegations and subagents.** Run multi-bot **group threads** (select recipients from the `@` menu), tracked **delegations** (`bot_delegate`), async **bot mail**, persistent background **subagents** and linked **Agent Teams**.
- **Phone-first and durable (Pi Durable).** Every turn, tool call, queue item, schedule and subagent commits to SQLite — restart mid-run and work continues. Built as an installable mobile PWA with swipe gestures, folded tool timelines, Peek tiles, inline diffs, Git worktrees, voice dictation and push notifications.
- **Host or shared Docker Computer.** Run bots directly in Host folders (`~/Nadi/bots/<name>/`) or inside a shared Linux **Computer** container with an automatic `~/Nadi/computer/` ↔ `/nadi` workspace bind, GUI Desktop, interactive terminals, custom packages and private proxied apps.
- **Browsers you share with your bots.** Built-in **Chromium** and optional **Camofox** with a live Browser panel, shared owner sign-ins, per-bot profile isolation and payment-confirmation checks.
- **Memory, skills and MCP.** Choose between Nadi's built-in lessons (`memory`) and [bundled Samskara](docs/extensions/writing/built-in.md#samskara-memory-nadi-samskarats). Nadi discovers `SKILL.md` files from several locations and supports preloading and teach-by-demonstration. To use [MCP servers](docs/product/customizing.md#mcp-servers-in-settings), connect a server in Settings and grant tools to each bot that needs them.
- **Safety and tool governance.** Per-bot tool groups and starter templates (`Full`, `Dev`, `Review`, `Research`, `Assistant`, `Read-only`), read-only `ls`/`find`/`grep`, tappable **Approval cards**, optional **Auto-review** and **Lancet Guard**, and a redacted **Secrets vault**.
- **Schedules, routines and webhooks.** Use `/schedule` for a one-off or repeating message in the current chat. Use a [routine](docs/product/routines.md) when you want a separate run history, a choice of where it delivers, a CodeMode program filter with approved actions, or a spend cap for model runs. Use a webhook when another service should trigger the work. A gate script can filter a scheduled routine or a generic webhook before it wakes a bot. A **Script only** routine runs without a model. See also [PR and repository watches, goal loops and Evals](docs/product/features-overview.md#8-automation-triggers-and-evals).
- **Any provider + function models.** Any Pi OAuth/API-key provider plus local **Claude Code CLI** (`--resume`), per-session thinking levels, and separate models for **titles**, **compaction**, **vision**, **classification** (cloud or local CPU) and **transcription**.
- **Multiplayer, themes and live self-editing.** Share sessions with presence, side chat, `@mentions`, reactions, shared notes, Take-turns steering and spend caps; customize themes and animated robot faces; hot-reload `web/`, drop-in `extensions/` and the Extension Gallery.

Browse the **[complete feature map](docs/product/features-overview.md)** for every capability in one place, or read the **[detailed feature reference](docs/product/features.md)**.

## Use Nadi on your phone

1. Connect the host and phone to the same [Tailscale network](DEPENDENCIES.md#phone-access).
2. With Nadi running, run `nadi phone --qr` on the host. From an extracted ZIP, use `node bin/nadi.js phone --qr`.
3. Scan the QR code or open the printed link on your phone, then confirm **Sign in as owner**. The link works once and expires in 15 minutes; run the command again for a new one. Anyone who has it can sign in as you, so keep it private. If the command could not make a link, it tells you where to get a code in Nadi.
4. On iPhone, use Safari's **Share → Add to Home Screen**. On Android, open the browser menu and tap **Add to Home screen** or **Install app**.

See [other ways to connect](DEPENDENCIES.md#other-ways-to-connect) for LAN or other tunnels.

## Platform status

Nadi is alpha software.

| Platform | Status                                                                                                                                                                                                                                                                                                                            |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux    | Tested.                                                                                                                                                                                                                                                                                                                           |
| Windows  | ZIP install, onboarding, Codex/provider sign-in, and start at login have been tried. The Computer can build and mount the automatic managed `~/Nadi/computer/` workspace (`/nadi`) with [local Docker Desktop](DEPENDENCIES.md#computer-on-docker-desktop) in Linux containers mode; optional custom Host folders are Linux-only. |
| macOS    | Uses the same [local Docker Desktop](DEPENDENCIES.md#computer-on-docker-desktop) build check and automatic managed `~/Nadi/computer/` workspace (`/nadi`) as Windows; real-machine File Sharing and builds are unverified until tested on macOS hardware. Optional custom Host folders are Linux-only.                            |

## Extensions and self-editing

Nadi is often edited from inside itself while it runs. Changes to `web/` reload every open browser, and changes to `src/server/extensions/` are reinstalled into the running server. Start with the [first extension guide](docs/extensions/writing/first-extension.md), then [docs/maintaining/self-editing.md](docs/maintaining/self-editing.md) for how to check a change on a throwaway copy (`node test/serve.ts`).

## Documentation

[docs/index.md](docs/index.md) lists every guide. Good starting points:

- [How Nadi works](docs/how-nadi-works.md) explains bots, workspaces and permissions.
- [Complete feature map](docs/product/features-overview.md) and [detailed feature reference](docs/product/features.md) cover every capability in Nadi.
- [Customizing](docs/product/customizing.md) explains how to tune Nadi without code.
- [Start at login](DEPENDENCIES.md#start-at-login), [backup, restore and update](DEPENDENCIES.md#backup-and-recovery), and [launcher configuration](DEPENDENCIES.md#configuration).
- [Extensions](docs/extensions.md), [code map](docs/maintaining/map.md), [architecture](docs/maintaining/architecture.md), and [SECURITY.md](SECURITY.md).

## More details

<details>
<summary><b>Remote access</b></summary>

To choose how Nadi is reached at startup, use the launcher menu or pass `--access`:

| Mode              | Who can connect      | Notes                                                                                               |
| ----------------- | -------------------- | --------------------------------------------------------------------------------------------------- |
| `local`           | This machine         | Listens on `127.0.0.1`                                                                              |
| `lan`             | Your local network   | All addresses, plain http                                                                           |
| `cloudflare`      | Anyone with the link | Free quick tunnel with https, no account needed. The address changes each time the launcher starts. |
| `tailscale`       | Your tailnet         | Plain http on the tailnet address, encrypted by the tailnet                                         |
| `tailscale-serve` | Your tailnet         | https at the machine's tailnet name, through `tailscale serve`; needs `tailscale` 1.52 or newer     |

Cloudflare mode needs `cloudflared`; on Linux the launcher can download the official release into `bin/` inside the selected data folder. To use another tunnel (ngrok), choose `local` and point the tunnel at port 8787.

`tailscale-serve` needs [Tailscale installed and connected](DEPENDENCIES.md#phone-access), with MagicDNS and HTTPS certificates enabled in the tailnet. The server stays on `127.0.0.1`, and the launcher mounts it at `/` on port 443 of the machine's tailnet name (`https://<machine>.<tailnet>.ts.net`). Notifications, dictation, and the home-screen app need https, so this is the Tailscale mode to pick for them. On Linux, a user who is not root runs `sudo tailscale set --operator=$USER` once.

</details>

<a id="configuration"></a>

<details>
<summary><b>Configuration</b></summary>

| Option            | Default                      | Purpose                                                                                                 |
| ----------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| `--access <mode>` | last choice                  | Skip the access menu                                                                                    |
| `-y`              |                              | Reuse the last access choice                                                                            |
| `--port`          | `8787`                       | Port to listen on                                                                                       |
| `--cwd`           | current folder               | Default folder for new sessions                                                                         |
| `--data`          | `~/.nadi` on a fresh install | Database, settings, uploads, and push keys. Use a folder only for Nadi, never your home or a shared one |
| `--host`          |                              | Listen on a specific address instead of choosing access                                                 |
| `--no-owner-link` | off                          | Omit the owner sign-in link and QR code from launcher output                                            |
| `--rotate-token`  |                              | Issue a new owner link and sign out devices that used the old one                                       |

Environment variables:

- **Data folder:** both the launcher and direct server prefer `--data`, then `NADI_DIR`, `NOID_DIR` and `PI_POCKET_DIR`. Fresh installs use `~/.nadi`.
- `--host` and `--port` take precedence over `NADI_HOST` and `NADI_PORT` (`NADI_ACCESS` is overridden by `--access`).
- `NADI_COMPUTER`: the shared Computer's container (`nadi-computer` on a fresh install, with `<name>-home` as its volume). `NADI_DOCKER` selects the Docker binary and `NADI_DOCKER_HOST` the engine.
- `NADI_GUARD=off` disables Lancet Guard. `NADI_LANCET_DIR` selects its directory.
- `NADI_BROWSER=host` / `computer`: selects Host vs Computer browser (`Camofox` takes precedence for Host bots when enabled). `NADI_BROWSER_PATH` and `NADI_BROWSER_ARGS` override the Chromium binary and flags.
- `NADI_SESSION_CACHE=off` and `NADI_CACHE_KEEPER=off`: disable client IndexedDB session cache or prompt-cache warming.

See [launcher configuration](DEPENDENCIES.md#configuration) for the full list and legacy fallbacks.

</details>

<details>
<summary><b>Architecture</b></summary>

| Path                     | Role                                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `bin/nadi.js`            | Entry point: checks Node and starts the launcher                                                                                   |
| `src/launcher/`          | Access menu, server supervisor, Cloudflare tunnel, Tailscale Serve, keys, QR code                                                  |
| `src/server/app.ts`      | The core: the durable harness over `pocket.sqlite`, the coordinator every commit goes through, access, sessions                    |
| `src/server/nadi/`       | Nadi's bot and Computer features: bots, the shared computer, approvals and auto review, bot mail, groups, desktop, terminal, teach |
| `src/server/extensions/` | Live-reloaded extensions: system prompt, artifacts, browser, subagents, schedules, session tools, codemode, and more               |
| `computer/`              | The shared computer's Docker image (adapted from rakazo, Apache-2.0)                                                               |
| `skills/`                | Built-in skills bundled for both Host bots and the Computer image (`/opt/nadi-skills/`)                                            |
| `web/`                   | The app: Preact and htm as plain ES modules; `web/faces/` draws the bots' faces                                                    |

Browsers render only committed state, sent as small updates over server-sent events, so a device that reconnects or joins late sees exactly what everyone else sees. [docs/maintaining/map.md](docs/maintaining/map.md) is a short map of the code, and [docs/maintaining/architecture.md](docs/maintaining/architecture.md) explains what the parts rely on.

</details>

<a id="updating-to-pi-14"></a>

<details>
<summary><b>Backup, restore and upgrading</b></summary>

Before a backup or restore, stop Nadi, its background writers and the Computer if you use it. Follow [Backup and recovery](DEPENDENCIES.md#backup-and-recovery) with the original **Data** path shown by the launcher. Keep the backup private: it contains secrets and browser sign-ins, and it doesn't replace backups of your Host files. Use the separate [Git and ZIP update procedures](DEPENDENCIES.md#updating) and keep the original port when updating or restarting.

Pi Durable 1.8.0 migrates `pocket.sqlite` to schema version 3, and Pi Durable 1.10.0 writes `pi.live` document version 4. Earlier builds cannot open a newer schema or document version; keep a stopped backup before upgrading. See [backup and recovery limits](DEPENDENCIES.md#backup-and-recovery) and [running as a systemd user service](docs/systemd.md).

</details>

## Development

Start with [Contributing](CONTRIBUTING.md) and the [code map](docs/maintaining/map.md). Nadi runs on Node 22.19 or newer; use Node 26 (`.nvmrc`) for pull request checks (`npm run check`, `npm run format:check`, `npm test`). To try a change without a model login or your existing data, [check it on a copy](docs/maintaining/self-editing.md#check-it-on-a-copy).

<a id="limitations"></a>

## Project status

Nadi is early software (alpha). Pi Durable is experimental and its API can change between releases; versions are pinned in `package.json`. Issues and pull requests are welcome: see [Contributing](CONTRIBUTING.md), and report security problems privately as described in [SECURITY.md](SECURITY.md).

Good to know:

- Only one server process can use the database at a time.
- Nadi is built for one owner. Guests can join sessions, but bots and the shared Computer are the owner's alone.
- A git worktree keeps a session's files apart; it is not a sandbox. Host bots and sessions can reach everything you can.

## Credits

Nadi is built on [Pi](https://pi.dev) and [Pi Durable](https://earendil.com/posts/pi-durable/) by Earendil, and is an independent project, not affiliated with Earendil. It is forked from [noid-bot](https://github.com/noid-one/noid-bot) by noid-one and Tanner Middleton's [Pi Pocket](https://github.com/TannerMidd/pi-pocket) (MIT; originally named Noid and Pi Pocket): see [FORK.md](FORK.md) and the [original MIT notice](LICENSES/MIT-lineage.txt). The shared Computer's image is adapted from [rakazo](https://github.com/elie222/rakazo) (Apache-2.0, see [computer/LICENSE-rakazo](computer/LICENSE-rakazo)), and its desktop layout follows [pi-web-desktop](https://github.com/isWittHere/pi-web-desktop). JetBrains Mono and Geist are bundled under the SIL Open Font License ([JetBrains Mono](web/fonts/OFL.txt), [Geist](web/fonts/Geist-OFL.txt)). Full credits are in [NOTICE.md](NOTICE.md).

## License

The Nadi 0.3.0 source tree is licensed as a whole under the [GNU Affero General Public License](LICENSE), version 3 only (`AGPL-3.0-only`). Earlier copies distributed under MIT remain under MIT. Third-party code and fonts retain their own licenses; see [Notices](NOTICE.md).

---

<p align="center">If Nadi is useful to you, a ⭐ helps other people find it. Questions, ideas and bug reports are welcome in the issues.</p>
