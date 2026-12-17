# How Nadi works

Nadi is a server that runs on your own computer. Docker is optional for the main app. The **Computer** uses Docker to run bots. **Evals** also uses Docker for execution trials; prompt-only comparisons do not need it. This page shows what lives where, who can touch what, and which parts are yours. To install it, see the [README](../README.md); for what it does and does not protect, see [SECURITY.md](../SECURITY.md).

## The pieces

```mermaid
flowchart LR
    you["Your phone or browser"] --> nadi
    subgraph host["Your computer, as your user"]
        nadi["Nadi server<br/>chats, bots, routines, permissions"]
        hostbots["Host bots<br/>work in a folder of yours"]
        subgraph docker["Docker (optional)"]
            computer["Computer<br/>one shared container"]
            evals["Evals<br/>sandboxed execution trials"]
        end
    end
    nadi --> hostbots
    nadi --> computer
    nadi --> evals
    nadi <--> provider["Model provider<br/>(online or local)"]
```

| Word     | What it is                                                                    |
| -------- | ----------------------------------------------------------------------------- |
| Host     | Your real computer, with your files                                           |
| Computer | A separate Linux in a Docker container, shared by every bot that works there  |
| Bot      | A name with instructions, tools, memory and its own conversation              |
| Om       | The main bot, which keeps an eye on the others (an install may rename it)     |
| Provider | Whoever serves the model, with your account or key                            |
| Pi       | The agent library Nadi is built on; Nadi uses its sign-ins, models and skills |

The model only thinks: it returns text and asks to use tools. Nadi runs those tools, on the host or inside the container depending on the bot.

## What lives where

```mermaid
flowchart TB
    subgraph host["Host"]
        code["Nadi's code (the checkout)"]
        data["Data folder (~/.nadi)<br/>chats, bots, settings, secrets,<br/>uploads, your extensions"]
        pi["~/.pi/agent<br/>sign-ins, models, skills"]
        agents["~/.agents<br/>agent files, skills"]
        yours["Your projects and everything else"]
        shared["Folders you choose to mount"]
    end
    subgraph computer["Computer (container)"]
        home["Its own home volume"]
        mounted["The mounted folders"]
    end
    shared -->|read-only or read-write| mounted
```

The Computer sees its own volume, its managed `~/Nadi/computer/` workspace mount at `/nadi` (`/nadi/bots/<name>` and `/nadi/shared`, automatic on native Linux Docker and local Docker Desktop), and — on native Linux rootful Docker only — any optional custom Host folders you mount in **Settings → Computer**. It does not see `~/.nadi`, your Pi sign-ins, or Host bot folders in `~/Nadi/bots/`.

## Host bot or Computer bot

A fresh install creates **Om** as a Computer bot. In [first-run setup](../README.md#first-run-setup), you can choose its placement before its first turn or extra chat. The move takes effect at the next server restart and does not copy files. Other bots can be moved from **Edit bot → Manage**.

Setup puts managed Host bots in `~/Nadi/bots/<name>/` and creates `~/Nadi/shared/` for shared Host work, while Computer bots use `~/Nadi/computer/bots/<name>/` and `~/Nadi/computer/shared/` (mounted at `/nadi/bots/<name>` and `/nadi/shared`). For download locations, see [Browser](#browser). In particular, Computer Camofox saves its kept downloads in the Computer volume, not in the `/nadi` workspace mount. `~/.nadi` is the default internal data folder, not a bot workspace.

| Access                        | Host bot                              | Computer bot                                                |
| ----------------------------- | ------------------------------------- | ----------------------------------------------------------- |
| Your files                    | Whatever your OS user can read        | The container's files and mounted folders                   |
| Nadi's data and Pi's sign-ins | Accessible as your OS user            | Not mounted by default                                      |
| Commands                      | Run as your OS user                   | Run inside the container                                    |
| Internet, LAN and tailnet     | As available on the host              | Possibly reachable, depending on Docker and host networking |
| Tools that run on the server  | Limited by the bot's tool permissions | Limited by the bot's tool permissions, not by Docker        |

Om delegates to specialist bots by default and can run commands and edit files directly with its granted tools. The starter pack's **Reviewer** is read-only.

```mermaid
flowchart LR
    bot["Computer bot"] -->|shell and files| box["Inside the container"]
    bot -->|delegation, memory, MCP| server["Nadi server on the host"]
    server --> outside["Your services and accounts"]
```

- **People.** The owner can do everything. A guest who can steer a session reaches what you reach, through the model. A viewer cannot make anything act.
- **This machine.** Any program running on it can act as the owner from `localhost`.
- **Lancet Guard**, the optional check on commands, is off until you turn it on.
- **Secrets.** A Computer bot’s command can receive a vault value only when an eligible owner turn names it in `bash` `secrets`, and only if the owner allowed that bot. Nadi does not save the value on the Computer, but other processes there can read it through `/proc` while the command, or anything it leaves running, is alive.
- **Mounted folders.** Every Computer bot can change a folder mounted read-write. Do not mount a folder a Host bot works in: a file such as `AGENTS.md` there becomes part of that bot's instructions.

## Browser

- **Chromium.** Ordinary Host sessions use isolated pages on the Host. In automatic mode, bots use the Computer's Chromium when a Docker engine is detected or configured. Without an engine, Host bots use a managed Chromium profile on the Host. Computer bots still need Docker.
- **Camofox.** If installed and enabled, Camofox handles the Browser panel and granted `browser` tool for eligible Host bots, even with Docker installed. On a Computer with the new image, enabled Camofox also handles the Browser panel and granted tool for Computer bots, without a Host install. Ordinary sessions and isolated Eval environments keep their existing browsers. See [browser overrides](../DEPENDENCIES.md#configuration).

A browser on the Host can reach Host loopback services and networks. The Computer’s browser uses the container’s network; its `localhost` is not the Host’s, and the LAN or tailnet may still be reachable. For the limits of this separation, see [SECURITY.md](../SECURITY.md).

On the Computer Desktop, **Camofox** opens a manual window even with the extension off. **Browser** and **Sign in for the bots → Open here** still use Chromium. Sign in in Camofox to share a login with Computer bots on the default Camofox profile. They get separate tabs, not private windows. **I'm done** saves and closes your manual Camofox tabs; it does not close the bots’ tabs. Signing out can affect everyone on the same profile. A bot with the Desktop tool can see any visible window without taking the lease, even during sign-in or with a separate profile. A person who reads its chat may see screenshots; Browser panel drivers can use the chat’s sign-in. Computer shell access uses the same OS identity. Don’t sign in here with accounts you need to keep private from Computer bots or shared-chat drivers. Pause a bot before using its visible window.

Computer Camofox can attach regular files only from the bot’s workspace on the Computer home volume or its managed `/nadi/bots/<bot>` workspace (never `/nadi/shared`, another bot’s folder, or extra mounted folders). The browser tool saves downloads to that workspace’s `Downloads` when it is on the home volume, or to a per-chat folder under `/home/nadi/shared/downloads/chats` when the workspace is not on the home volume. Manual Camofox downloads go to `/home/nadi/shared/downloads`. If a download is still saving, **I'm done** waits briefly; leave the window open and try again if asked. Nadi reports files that could not be saved or were cancelled. Complete files that could not be placed are kept under `/home/nadi/.nadi-camofox/manual-downloads/` on the Computer. Browser panel downloads that no bot tool call collects are temporary. Local pages (`file:`) are blocked in Computer Camofox, including saved addresses. Host Camofox and Chromium keep separate profiles.

Managed Host bots normally share sign-ins. Use a bot's Browser panel to sign in; it does not use your personal browser profile. See [Camofox profile settings](maintaining/architecture.md#optional-host-browser-engine) for what it saves and how to keep profiles separate.

## What happens to a message

```mermaid
sequenceDiagram
    participant Y as You
    participant N as Nadi server
    participant M as Model provider
    participant P as Host or Computer
    Y->>N: message to a bot
    N->>M: instructions, skills, memory, history, tool list
    M->>N: asks to run a tool
    N->>N: may this bot? is your OK needed?
    N->>P: run it
    P->>N: output
    N->>M: output
    M->>N: answer
    N->>Y: answer and notification
```

What goes to the model leaves your computer for the provider, unless the model is local. Each step is stored, so work continues after a restart.

## Bots, sessions and handing work over

**A bot is who; a session is one conversation.** The rest are ways to pass work around.

```mermaid
flowchart TB
    om["Om"] -->|bot_delegate: a request with a result| other["Another bot"]
    om -->|team, session mode| session["Session<br/>one conversation in a folder"]
    om -->|team, quick mode| helper["Subagent<br/>a temporary helper"]
    group["Group: several bots in one chat"] --- om
    group --- other
    routine["Routine: a schedule"] -->|wakes| other
```

| Concept     | What it is                                           | Use it for                 |
| ----------- | ---------------------------------------------------- | -------------------------- |
| Bot         | A lasting profile: name, instructions, tools, memory | A job that repeats         |
| Session     | One conversation in a folder, with a model           | One concrete task          |
| Delegation  | One bot asks another and gets the result back        | Splitting work             |
| Bot message | A note to another bot (`bot_delegate` `send`)        | Telling it something       |
| Subagent    | A helper born for one task                           | Work in parallel           |
| Group       | Two to eight bots in one thread                      | Discussing or coordinating |
| Routine     | A scheduled message to a bot                         | "Every weekday at 8:00"    |

## Instructions, skills, memory and extensions

```mermaid
flowchart LR
    file["Agent file<br/>~/.agents/agents/*.md"] -->|makes the bot| bot["Bot"]
    project["The folder's AGENTS.md"] -->|project rules| bot
    skills["Skills<br/>folders with SKILL.md"] -->|procedures, read when needed| bot
    memory["Memory"] -->|lessons| bot
    extensions["Nadi extensions"] -->|tools and screens| bot
    mcp["MCP servers"] -->|outside tools| bot
    pi["~/.pi/agent"] -->|sign-ins and models| bot
```

| Piece      | What it adds                                 |
| ---------- | -------------------------------------------- |
| Agent file | Who the bot is and what it may use           |
| Skill      | How to do something; it grants no permission |
| Extension  | Code inside the server: tools or screens     |
| MCP server | Tools served by another program              |

Built-in extensions ship with the code. These start **off**: Camofox, Antigravity, Lancet Guard, Evals, External history, Samskara and Apps. Samskara is bundled and can be enabled in setup or Settings. Your own extensions go in the data folder's `extensions/`.

**Delegated work.** A bot can give a short status update while it waits for subagents, nested requests or background tasks started with explicit `notify: true`. Their reports wake the bot to finish its answer. A subtree inactivity watchdog alerts the requesting chat passively if delegated work goes quiet, `bot_delegate` status checks return live child state, and an optional `(resourceKey, role)` soft-guard warns before starting duplicate concurrent work on the same target. If child work misses its deadline, the receipt says **Needs review** rather than treating a progress update as the answer.

**Antigravity on Host.** In a private bot chat, give Antigravity an absolute project folder to work outside the bot’s workspace. Only Antigravity uses that folder; the bot and its other tools stay in their workspace. The Host card lets you approve once or, when offered, remember the folder and its subfolders for that bot alone. Direct and delegated permissions are separate; delegation still follows the configured bot list and limits. Remove remembered permissions in **Settings → Antigravity**, then Save. A card from a verified bot hand-off appears in the chat where you started the work, even if another bot handed it on. The owner answers there; the requesting bot still runs the job. On Linux, runs launch in their own `systemd` user scope so restarting Nadi does not kill active jobs, use a configurable idle watchdog (20 minutes by default), and appear in Lineage for non-Group chats. A resume keeps the original folder. Groups keep their own approval rules and stay inside their workspace.

## What comes with Nadi, and what you add

```mermaid
flowchart TB
    subgraph ships["Comes with Nadi"]
        app["App and server"]
        included["Om, built-in extensions, the om skill"]
        image["The Computer's image (optional)"]
    end
    subgraph adds["Yours, added as you go"]
        accounts["Provider sign-ins and chosen models"]
        bots["Your bots, skills and memory"]
        data["Your data folder"]
    end
    subgraph outside["Other programs, optional"]
        tools["Docker, a browser, Tailscale or Cloudflare,<br/>MCP servers"]
    end
    ships --- adds
    adds --- outside
```

See [setup requirements](../DEPENDENCIES.md#setup) for Node, shells and optional tools, and [platform status](../README.md#platform-status) for what has been tested.
