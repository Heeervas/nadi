# Run Nadi as a systemd user service

<a id="run-noid-as-a-systemd-user-service"></a>

On Linux with a systemd user manager, [`contrib/systemd/nadi.service`](../contrib/systemd/nadi.service) is a template for a **new** installation. It runs the normal launcher as your user, bound to `127.0.0.1:8787`, without a terminal.

**Already running Nadi?** Keep your installed unit's name (including `noid.service`), start command, data path, environment file and drop-ins. Updating the checkout does not require installing this template or starting a second instance. Old copied units can still use `bin/pi-pocket.js`, which forwards to the same launcher. If the executable used by your existing unit is no longer available, update its path while keeping the same data settings. If you deliberately replace an existing start recipe, first schedule downtime, save the old recipe, stop its launcher and server, confirm the port is free, and make a private, verified copy of the complete data folder. Reuse its effective data path. Don't remove locks to force a switch. Reconcile any old launcher-owned Tailscale Serve mount separately; this sample does not set up phone access.

## Prepare the unit

Make an editable copy of the template and replace **every** `/path/to/` value before installing it:

- **Node:** use the absolute path to a patched Node binary. The app requires Node 22.19 or newer; use patched Node 26 (26.15.1 or newer in 26.x, for CVE-2026-143945) to match the project's validation runtime. Check the chosen binary with `--version` and use it to run `<checkout>/bin/nadi.js --help`. The unit does not load shell startup files or version-manager hooks.
- **Checkout:** use the same absolute checkout path in `WorkingDirectory` and before `/bin/nadi.js` in `ExecStart`. Install its dependencies first as described in the [README](../README.md).
- **Data:** keep the explicit `--data` flag and use the absolute path you want Nadi to use, for example `%h/.nadi` on a new install. It takes precedence over `NADI_DIR`, `NOID_DIR` and `PI_POCKET_DIR`. `%h` means your home; `--cwd "%h"` sets the starting folder for new sessions, not the data folder.

Keep `--access local --host 127.0.0.1 --port 8787 --no-owner-link` and `UMask=0077`. The access, host and port flags take precedence over their environment settings. Don't add `--rotate-token`. In `ExecStart`, quote arguments that contain spaces and escape literal `%` and `$` as `%%` and `$$`. To override the command in a drop-in, clear it with an empty `ExecStart=` first, then supply the entire command.

`PATH` is intentionally narrow. Add only trusted directories for commands needed by your setup. The template's optional `%E/nadi/service.env` is under your systemd user configuration directory (normally `~/.config`). Keep any such file owner-only (`0600`), with `KEY=VALUE` lines in systemd's environment-file syntax, not shell code. Don't put keys in the unit or paste the environment into reports. This template does not rename or read an existing `~/.config/noid/service.env`; keep that reference in an installed unit that already uses it.

The host's Camofox browser constantly rewrites its throwaway profile in the service's temp folder. If that folder is on disk, set `NADI_CAMOFOX_TMPDIR` to an absolute folder in memory, such as `/tmp` where that is a tmpfs. Saved logins and downloads stay in the data folder.

## Install a new unit

Verify the prepared copy before putting it into your user unit directory. The file should be named `nadi.service` and not replace an existing unit. For example, from the directory with your prepared copy:

```bash
systemd-analyze --user verify "$PWD/nadi.service"
```

After verification succeeds, put it at `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/nadi.service`, then run:

```bash
systemctl --user daemon-reload
systemctl --user enable --now nadi.service
systemctl --user show nadi.service -p FragmentPath -p UnitFileState -p ActiveState -p MainPID
```

Open `http://127.0.0.1:8787` from the host and confirm the app is ready and the listener is loopback-only. For another device on an already approved private HTTPS route, use **Sign in another device → Sign in as me (owner)** from the local browser. Enter the one-time code on the other device; the local link can point at loopback. With `--no-owner-link` the launcher doesn't print the reusable owner link or its QR code. This does not erase old log entries.

For startup without logging in, check `loginctl show-user "$USER" -p Linger`. If approved, the operator enables it with `loginctl enable-linger "$USER"` (local policy may require an administrator). This affects the user's other services too. Verify an actual reboot without login; enablement alone doesn't establish that. Linger doesn't keep a sleeping host awake or recreate a graphical login. In WSL, systemd and linger do not by themselves keep the distro running; verify its lifecycle separately.

## Before updating an existing installation

If you relied on the earlier implicit defaults, record and save the choices you want to keep **on the old version**, before the upgrade:

- **Title model:** copy the effective `provider/model` shown in **Settings → Models → Title model** and save it explicitly. Otherwise automatic naming will be off after the update. No existing title is changed.
- **Computer workspace:** on native Linux Docker (host UID 1000) and local Windows/macOS Docker Desktop (Linux containers mode; macOS real-machine File Sharing unverified), Nadi automatically creates `~/Nadi/computer/` (`bots/` and `shared/`) and mounts it read-write at `/nadi`. Optional custom Host folders remain native Linux rootful Docker only. The older `/mnt/agents-workspaces` bind and `NADI_WORKSPACES_DIR` / `NOID_WORKSPACES_DIR` overrides are retired; **Settings → Computer → Recreate computer** drops any legacy `/mnt/agents-workspaces` bind while preserving unrelated user binds. Existing files in `~/agents-workspaces/` are never modified or deleted.
- **Computer app ports:** if you use the earlier implicit app bridge, set `NADI_COMPUTER_APP_NETWORK` in that same environment to the exact name of that internal bridge. Unset means Nadi stops supervising apps through the bridge and does not attach it on a future recreate. It does not detach an already attached container.
- **Evals:** save the effective Evals root and allowed repository roots in **Evals → Settings** if you want to keep them. Existing saved templates, revisions and runs do not change; for a new suite or sample, set its `base.model` to the intended available model before Preview. Do not move existing runs to the new default root. If you have never enabled Evals, no action is needed.

For a rollback, keep the same data directory, binds, explicit selections and environment pins. Restore the earlier code and original launcher recipe, not a second unit or an empty store. Earlier code may restore implicit behavior for settings left unset; verify those settings before starting it. No data migration is needed for these default changes.

## Move the original main bot to Host

This is a one-time operator cutover, not a normal restart or an installation step. Do not do it live. Use a throwaway Nadi store first. The original main-bot session and its routine targets keep their IDs; other bots and old chats stay where they are. This does not add Computer maintenance or automatic restart.

1. Arrange a bounded no-due window through phone readback, with time to stop if verification fails. Check routine next times, targets, and pending work from the owner UI. Resolve old absolute paths in routine text before release. Pause incoming work, drain the queue, quiesce Computer writers, stop the permanent unit, and verify both child and launcher exited. **Do not cancel schedules:** cancellation removes the record. If no safe gap exists, defer.
2. Make a private stopped copy of the whole data directory and verify it against the stopped source. Retain and verify a read-only backup of the exact Computer home volume. From that volume stage only the original bot's `bots/noid` in a private directory; do not follow escaping links, copy sockets/special files, or import other bots, browser profiles, or credentials. Check contents, ownership and modes, and publish to the verified, empty, non-redirected destination without overwriting. Keep the source and both backups. If ownership or the source subtree is ambiguous, stop.
3. The owner prepares `~/.agents/agents/om.md`: `name: Om` (or `Noid`), top-level `main: true`, and `nadiFolder:` pointing to the canonical Host workspace. `noid.md` is a fallback only if `om.md` is absent; the two files must not both set `main: true`. A non-empty file body sets Om's instructions; a blank body leaves the stored instructions unchanged, including on `/reload`. Cutover preserves the current model, tool and skill choices. A separate `hostDevelopment: true` enables the pilot's Host coding tools and Host session/worktree creation, subject to the existing selection. The file or `main: true` alone cannot move Om or grant that authority.
4. For the reviewed startup only, set `NADI_HOST_CUTOVER_UNTIL` in the unit's owner-managed environment to the end of the quiet window (UTC ISO timestamp, no more than one hour away). The startup uses a paused Durable store, refuses outstanding inputs or a routine that may become due in that window, and checks again before resuming. Keep ordinary traffic stopped. An unavailable or expired window is a refusal, not a routine hold or a retry recipe; stop and inspect before trying again. Do not leave the launch request in the unit settings after verification.
5. Before the deadline, read back the original phone URL/history, Host Files, a harmless direct-owner Host write and worktree, unchanged Computer placement for another bot, and unchanged routine identity/target/history. Restore normal traffic only after these pass. Without the opt-in, or if the file goes missing or changes placement, the original stays on Host and its newly granted Host tools refuse work. The Host shell, once admitted, still has the service user's authority: this is not a sandbox.

An owner-opened fresh Om chat follows the original chat's Host development turn rules while both chats are private on Host and the original's current agent file still opts in. Its enabled Host tools can run on direct owner turns and eligible automatic turns in that chat, including delegation results, bot messages, requested results, and scheduled messages. External webhooks and their relays, shared or guest chats, chats with active invites, and eval trials do not qualify. Forks, linked chats, subagents, and separate delegation or routine chats do not inherit the fresh chat's Host grant. Computer maintenance remains available only on direct owner turns in the operator-managed original chat. For placement through first-run setup, see [Onboarding](maintaining/onboarding.md#2-where-bots-work).

A new reminder set by Om during an external webhook or watch turn keeps that origin when it wakes, so it cannot unlock Host development later. Turning off **Main bot's session tools** holds scheduled messages in both the original chat and owner-opened fresh Om chats. When eligible fresh Om starts a Host session, `session_start` can deliver the first message to that exact session; it does not pass on Om's Host development grant.

The same limits apply in the original and fresh chats:

- An owner's own scheduled turn gets read-only Samskara access when eligible.
- Granted `gate`, `routine`, and `webhook` tools can run or attach Host gate scripts from eligible internal turns, not just direct owner messages.

If Om already runs on Host, rename the legacy file to `om.md` and keep `main: true` and the same Host workspace. Normal agent-file sync (including at startup) updates the original bot's binding and applies a non-empty body. If the file goes missing, restore it at its bound path. Once Om is bound to `om.md`, moving it back to `noid.md` does not restore the binding. Do not run the one-time cutover again. Reverting directly to an older server while the saved binding still points to `om.md` requires the paired stopped-store and agent-file backup, not just renaming the file back.

Generic send, schedule and watch tools keep the old Computer boundary for other existing sessions. A guarded `session_start` may send its initial input to the Host session it just created, not dispatch to an independent Host session. Manage the adopted agent file outside the app; owner Tools can read its local choices or follow them without writing the file.

If cutover was refused before the placement commit, the Computer placement remains authoritative. If it committed and readback fails, stop the service before restoring the verified pre-cutover store and compatible build/configuration. Keep the staged Host workspace and reconcile any new work before restoring; do not roll back the Computer volume just to undo placement. Rehearse restore on disposable data (`--data <scratch>` at a different canonical `--data` path leaves the matching Computer home volume untouched unless `--restore-computer-volume` is passed; older backups without a recorded source path also require `--restore-computer-volume`). No automatic rollback is performed.

## Diagnose or roll back

Before downgrading to a build that predates fresh Om chats, stop Nadi and keep a copy of the current data. The older build keeps the original Om chat but cannot resolve normal fresh Om chats as Om; use a compatible build to access those chats again. Do not overwrite newer history with an older backup just to downgrade the code.

Substitute your actual installed unit name in the commands below if it differs from `nadi.service`.

- Use `systemctl --user status nadi.service` and, if needed, inspect `journalctl --user -u nadi.service` privately. Confirm app readiness in the browser, not just an active unit. **Settings → Restart server** replaces the child, not the launcher.
- If the launcher fails repeatedly, systemd stops after the start-rate limit. Check the Node/checkout paths and port ownership first; after fixing the cause use `systemctl --user reset-failed nadi.service` and `systemctl --user start nadi.service`. A stop signals the launcher first so it can close its server child; systemd bounds the wait.
- To undo this new installation, run `systemctl --user disable --now nadi.service`, wait until the launcher and server are gone and their port is free, remove only the unit and drop-ins installed for this change, and run `systemctl --user daemon-reload`. If you replaced a start recipe, restore it with the same data. Don't delete locks, roll back the database, or rotate tokens merely to undo the unit change. Restore prior linger only with approval and after checking other services that depend on it.
