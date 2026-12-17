# Back up Hermes SQLite databases

[`sqlite-wal-backup.py`](../../scripts/sqlite-wal-backup.py) runs independently of Nadi on Linux, macOS and Windows with Python 3.11+ and its standard SQLite module. The supplied Linux timer checks daily and publishes at most once per 72 hours, keeping **two verified generations**. No timer is installed by Nadi.

## Configure and try it manually

Choose a dedicated destination owned by the backup identity, outside all source data and shared mounts. Use a local filesystem that supports atomic rename. On Linux and macOS, the exporter locks the directory. An existing destination must be mode `0700`; the script creates private directories (`0700`) and files (`0600`) without changing existing permissions. Plan for **two retained generations + one incoming staging copy** and at least **1024 MiB** of free space beyond the incoming copy. The check measures source DB and WAL bytes against available destination space; existing generations already consume space. This is a preflight estimate, not a quota: busy sources and other processes can grow after the check. Prefer a separate filesystem from live data.

Replace the sample paths with your approved paths. Use a stable checkout, not a task worktree:

```bash
python3 /path/to/sqlite-wal-backup.py --hermes-root /path/to/hermes-root --dest /path/to/private-backups --dry-run
python3 /path/to/sqlite-wal-backup.py --hermes-root /path/to/hermes-root --dest /path/to/private-backups
python3 /path/to/sqlite-wal-backup.py --dest /path/to/private-backups --status --json
```

`--hermes-root` discovers only `state.db`, `lcm.db` and `response_store.db` at the root and directly under `profiles/<name>/`. It refuses symlinks in the discovery layout and for DB files and their sidecars. For any other SQLite layout, replace `--hermes-root` with repeatable `--source 'label=/absolute/file.db'` arguments. Labels must be unique. New labels are accepted automatically, but publication is refused if any label from the last published manifest is missing. If you intentionally remove a source, run once with `--allow-missing-sources` after checking the remaining sources. Zero-byte DB files are rejected even with this override. Use trusted source paths; do not retarget or replace source paths while a run is in progress.

`--dry-run` checks discovery, read access to existing files and disk space without opening SQLite or creating anything at the destination. It does **not** establish that SQLite can open or back up the databases. Before scheduling, run one approved backup using the identity the timer will use and check the published status. `--status` reports the last published generation, age, verified count and total DB bytes from its manifest; it does not rehash or rerun integrity checks. It exits nonzero if no backup is recorded or the pointer/manifest cannot be read. `--json` gives one machine-readable result, including `last_good` on operational failures if available.

### Windows snapshots

Use a private local directory with Windows ACLs restricted to the backup and Nadi accounts. Neither the exporter nor Nadi verifies Windows ACLs. The exporter locks `.lock` during rotation. Leave this file in place. From PowerShell in the repository, run

```powershell
$dest = "$env:USERPROFILE\hermes-db-backups"
py -3 scripts/sqlite-wal-backup.py --hermes-root "$env:USERPROFILE\.hermes" --dest $dest
py -3 scripts/sqlite-wal-backup.py --dest $dest --status
```

For an AppData install, use `"$env:LOCALAPPDATA\hermes"` as the root. Set Nadi's `snapshotDir` to the destination and rerun the exporter to refresh it. The exporter flushes files on Windows but cannot sync directory entries after rename.

### Docker-owned `0600` databases

The script opens existing sources in SQLite URI `mode=ro`; there is no read-write or immutable fallback. SQLite may still need existing readable `-wal` and `-shm` files, or access to manage WAL shared memory itself. If the host identity cannot open the database and sidecars, **do not** `chmod`, `chown`, loosen container permissions, or copy live SQLite files with `cp`.

Use the existing authorized Hermes container identity instead. Bind-mount the script read-only and a dedicated private backup directory read-write for that identity, following the existing container configuration procedure. Use already-authorized Docker access; do not add Docker privileges to run this job. Example with placeholders (set `HERMES_UID_GID` to the existing Hermes UID and GID):

```bash
docker exec --user "$HERMES_UID_GID" "$HERMES_CONTAINER" python3 /mounted/sqlite-wal-backup.py --hermes-root /container/source --dest /container/private-backups
```

Use the in-container source and destination paths. For this route, set `ExecStart` in the reviewed service copy to the equivalent `docker exec` command with absolute executable path and literal operator-verified arguments, including `--min-interval-hours 72`. The script sets its own private umask inside the container. Check status through that same identity; the host user may not be able to read the destination, by design.

## Schedule (operator only)

Review the [service](../../scripts/systemd/hermes-db-backup.service) and [timer](../../scripts/systemd/hermes-db-backup.timer) templates, substitute the verified paths in `ExecStart`, and install the reviewed copies as `hermes-db-backup.service` and `hermes-db-backup.timer` in your systemd user unit directory. Quote entire arguments containing spaces. After the manual backup succeeds, the operator can run:

```bash
systemd-analyze --user verify ~/.config/systemd/user/hermes-db-backup.{service,timer}
systemctl --user daemon-reload
systemctl --user enable --now hermes-db-backup.timer
systemctl --user list-timers hermes-db-backup.timer
```

The calendar timer fires daily with up to 10 minutes of jitter. `Persistent=true` lets systemd catch up once when the timer resumes after a missed firing. On each invocation, the service's `--min-interval-hours 72` compares the latest verified manifest timestamp under the destination lock. If it is less than 72 hours old, the service exits successfully without publishing or pruning (`skipped: true` with `--json`). The next eligible daily firing may be later than exactly 72 hours. Manual runs are ungated unless you pass `--min-interval-hours`. To undo scheduling, use `systemctl --user disable --now hermes-db-backup.timer`; it does not delete backups or stop a currently running service. Check failures in `journalctl --user -u hermes-db-backup.service` and compare the age from `--status` with the expected cadence.

## Publication and recovery

The script uses SQLite's online backup API against the active writer. Each staged database is closed, reopened read-only and must pass `PRAGMA integrity_check` before publication. Each copy is self-contained (no WAL needed). The private `manifest.json` records the UTC timestamp, source labels, SHA-256 digests of the canonical source paths, copy sizes and SHA-256 checksums, and per-DB verification status. **These are independently consistent snapshots, not a cross-database transaction.**

The exporter atomically replaces `latest` with a relative symlink on Linux and macOS or a text file containing `generations/<UTC ID>` on Windows. Both readers accept either format. A backup failure before publication leaves that pointer and prior generations intact. Retention runs only after publication; a retention warning means the new generation is usable but disk cleanup may still be needed. After an uncatchable kill or power loss, inspect any `.staging-*` directory or unreferenced generation only after confirming no backup is running. Do not remove the generation referenced by `latest`.

For a recovery check, resolve `latest` to a specific generation, match its numbered files to the original labels using `manifest.json`, verify their SHA-256 checksums, and open the recovered copy in a disposable location with SQLite's `PRAGMA integrity_check`. Pin/copy the generation before an upcoming rotation. Do not overwrite a live database or mix a recovered file with old WAL/SHM files. Stop the owning runtime and follow its restore procedure if a live restore is needed.
