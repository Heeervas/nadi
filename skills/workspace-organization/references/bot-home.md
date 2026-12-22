# Bot-home organization kit

Use this guide on request, for example: `/skill:workspace-organization Help me decide where this bot should keep its files`. Start by proposing where the files go. This is a map, not a scaffold, migration, or routine to run on startup. See the [copyable AGENTS.md](bot-home-template.md) and [three worked examples](bot-home-examples.md).

## Start with the home you actually have

1. Confirm the bot's placement, its configured workspace and the current chat's working directory (CWD) using the information and tools you have. A chat may be in a project rather than the bot's home or may still use an older CWD. If the destination or your access is uncertain, ask instead of trying paths or creating a new home.
2. If you have read access, start with the home's `AGENTS.md` and existing folders. Keep equivalent layouts and instructions; for example, use an existing `desk/` or `clients/` where it already owns that work. For a planning request, report where the item would go without writing anything. Separately authorize any moves or cleanup; start those with a read-only inventory.
3. An existing project, service or records system keeps its own work and authoritative files. For bot-owned work, create only the folder a real item needs, and only with the right write access. Name what the bot owns, what it may reference, and what it must hand back to the owner.

## Use the paths for your placement

| Where the bot runs                     | Bot home                                                                                                                                    | Shared folder for that environment                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host                                   | `~/Nadi/bots/<slug>/` by default, or its configured Host folder                                                                             | `~/Nadi/shared/` for the managed Host layout; confirm access before using it from a custom home                                                                           |
| Computer with the managed bind         | `/nadi/bots/<slug>/` by default, or the configured Computer workspace. The default is backed by `~/Nadi/computer/bots/<slug>/` on the Host. | `/nadi/shared/`, backed by `~/Nadi/computer/shared/` on the Host. Use the shared path actually in effect; Nadi may still use the volume path during shared-folder import. |
| Computer without the managed workspace | Nadi can use `/home/nadi/bots/<slug>/` in the Computer volume instead.                                                                      | `/home/nadi/shared/` in the Computer volume                                                                                                                               |

`~` above means the Host user's home where a Host path is shown. Inside the Computer, use its own paths. The managed bind exposes the Computer workspace subtree, **not** Host bot homes or the Host shared folder. The volume fallback is separate, not a synced copy. Extra binds are available only as configured and granted; do not assume any exist or add one to make this layout work. A shared folder is not a private mailbox or an access-control boundary. If the recipient cannot reach the same shared root, ask for an approved transfer rather than copying across environments yourself.

## Full map: use only the parts you need

```text
<assigned-bot-home>/
  AGENTS.md              Short map of what the bot owns and where work goes (loaded by Nadi)
  GOALS.md               Optional active multi-day owner outcomes (loaded by Nadi when non-empty)
  DESK.md                Optional review, waiting-on and next-action links
  inbox/                 Unfiled captures and files
  areas/<area>/          Ongoing responsibilities and local working context
  projects/<effort>/     Finite bot-owned efforts, briefs and working notes
    README.md            Goal, current state, next action and source pointers
    inputs/              Selected inputs needed to resume; keep provenance
    assets/              Project-local images, audio and working media
    deliverables/        Retained outputs this project owns
    scratch/             Regenerable renders, logs and intermediate exports
  routines/              Reusable instructions, inputs, examples and when to stay quiet
  reference/             Reusable templates, assets, examples and source maps
  tools/<utility>/       Maintained source, README, example config and dependency spec
  data/<purpose>/        Small, intentionally retained, bot-owned cross-project state
  outbox/                Prepared files awaiting review, delivery or handoff
  archive/               Readable closed material with a reason to keep it
  tmp/                   Recoverable investigations not assigned to a project or area
  .cache/                Platform-managed where applicable; not a filing destination
<environment-shared>/
  handoffs/<handoff>/    Deliberate transfers: sender, recipient, files and next action
```

## Keep one owner for each fact or file

- **Working file and source:** Use `inbox/` until an item has an owner; then file only what's needed in an `area` or a finite `project`. Record the original source and date for any kept input. A working note can point to an external record without copying it. Do not mirror whole inboxes or records systems into `data/`, or promote private notes to general memory by default.
- **Next action:** Put it with the work, such as in the area note or the project's `README.md`. `DESK.md` links there for review; it is not a second status database. Keep a reusable recipe in `routines/` separate from actual scheduling, run history, and output. Writing a recipe does not activate it.
- **Latest delivery:** Until approved, keep a draft in `outbox/` or link from there to the working file. Keep the final bot-owned output with its project, or point to the authoritative published/sent copy. Record the date, destination, version or pointer, and receipt if available. A handoff note identifies sender, recipient, files and next action; keep the transfer separate from the source of truth. No receipt means not confirmed delivered.
- **Close and retain:** Link to the result and retain readable closed material in `archive/` only if there's a reason to keep it. Don't archive a second copy of a project that already owns its history. `tmp/` in the bot home is for recoverable work; `/tmp` is for disposable process scratch. Confirm ownership and retention before removing anything.
- **Leave platform files where they belong:** Keep portable utility source and dependency specs, not installed virtual environments, binaries or deployed service state. Downloads, chat attachments, browser profiles, secrets and backups stay in their native or authorized homes. Select only the inputs needed for the work. Neither `.cache/` nor the app's internal data directory is a place to file working records.
