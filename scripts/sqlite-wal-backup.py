#!/usr/bin/env python3
"""Publish and rotate verified, per-database SQLite snapshots."""

import argparse
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import stat
import sys
import tempfile
import time


IS_WINDOWS = os.name == "nt"
if IS_WINDOWS:
    import msvcrt
else:
    import fcntl

HERMES_NAMES = ("state.db", "lcm.db", "response_store.db")
GENERATION_FORMAT = "%Y%m%dT%H%M%S.%fZ"
GENERATION_NAME = re.compile(r"[0-9]{8}T[0-9]{6}\.[0-9]{6}Z")
CONSISTENCY = "Each database is consistent independently; no cross-database transaction."
MIB = 1024 * 1024


class BackupError(Exception):
    pass


def parse_args():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog="For Docker-owned 0600 sources, run under the existing container UID. "
        "Never loosen source DB/WAL/SHM permissions.",
    )
    parser.add_argument("--dest", type=Path, required=True, help="dedicated private backup directory")
    sources = parser.add_mutually_exclusive_group()
    sources.add_argument("--source", action="append", default=[], metavar="LABEL=DB_PATH")
    sources.add_argument("--hermes-root", type=Path, help="discover known DBs at root and profiles/NAME")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="check paths and space, without copying")
    mode.add_argument("--status", action="store_true", help="report the last published generation")
    parser.add_argument("--keep", type=int, default=2, help="verified generations to retain (default: 2)")
    parser.add_argument("--min-free-mb", type=int, default=1024, help="free-space reserve in MiB (default: 1024)")
    parser.add_argument("--min-interval-hours", type=int, default=0,
                        help="skip publication if the last backup is younger than this (default: 0)")
    parser.add_argument("--allow-missing-sources", action="store_true",
                        help="allow publishing without labels from the last backup")
    parser.add_argument("--json", action="store_true", help="emit one JSON result on stdout")
    args = parser.parse_args()
    if args.keep < 1 or args.min_free_mb < 0:
        parser.error("--keep must be positive and --min-free-mb must be non-negative")
    if args.min_interval_hours < 0:
        parser.error("--min-interval-hours must be non-negative")
    if args.status == bool(args.source or args.hermes_root):
        parser.error("specify --source or --hermes-root for backup/dry-run, neither for --status")
    return args


def entry_info(path):
    """Reject symlinks before inspecting their targets, including dangling links."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(info.st_mode):
        raise BackupError(f"refusing symlink: {path}")
    return info


def hermes_sources(root):
    root = root.resolve(strict=True)
    if not root.is_dir():
        raise BackupError("--hermes-root must be a directory")
    directories = [root]
    profiles = root / "profiles"
    info = entry_info(profiles)
    if info is not None:
        if not stat.S_ISDIR(info.st_mode):
            raise BackupError("profiles must be a directory")
        for profile in sorted(profiles.iterdir()):
            profile_info = entry_info(profile)
            if profile_info is not None and stat.S_ISDIR(profile_info.st_mode):
                directories.append(profile)
    for directory in directories:
        for name in HERMES_NAMES:
            path = directory / name
            if entry_info(path) is not None:
                yield path.relative_to(root).as_posix(), path


def exact_sources(sources):
    for source in sources:
        label, _, filename = source.partition("=")
        if not label.strip() or not filename:
            raise BackupError("--source needs a nonempty LABEL=DB_PATH")
        path = Path(filename).expanduser()
        yield label, path.parent.resolve(strict=True) / path.name


def source_size(path, *, optional=False):
    info = entry_info(path)
    if info is None and optional:
        return 0
    if info is None or not stat.S_ISREG(info.st_mode):
        raise BackupError(f"expected a regular SQLite file: {path}")
    if not os.access(path, os.R_OK):
        raise PermissionError(errno.EACCES, os.strerror(errno.EACCES), str(path))
    if not optional and info.st_size == 0:
        raise BackupError(f"zero-byte database file: {path}")
    return info.st_size


def source_budget(label, path):
    try:
        if path.suffix != ".db":
            raise BackupError("expected a .db filename")
        db_bytes = source_size(path)
        wal_bytes = source_size(path.with_name(path.name + "-wal"), optional=True)
        source_size(path.with_name(path.name + "-shm"), optional=True)
        source_size(path.with_name(path.name + "-journal"), optional=True)
        return db_bytes + wal_bytes
    except (OSError, BackupError) as exc:
        raise BackupError(f"source {label!r}: {exc}") from exc


def discover_sources(args):
    entries = (hermes_sources(args.hermes_root.expanduser()) if args.hermes_root
               else exact_sources(args.source))
    sources = {}
    incoming = 0
    for label, path in entries:
        if label in sources:
            raise BackupError(f"duplicate source label: {label!r}")
        incoming += source_budget(label, path)
        sources[label] = path
    if not sources:
        raise BackupError("no allowlisted SQLite databases found")
    return sources, incoming


def private_directory(path):
    info = entry_info(path)
    if info is None:
        return False
    if not stat.S_ISDIR(info.st_mode):
        raise BackupError(f"expected a directory: {path}")
    if not IS_WINDOWS and (stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != os.geteuid()):
        raise BackupError(f"expected a directory owned by the backup UID with mode 0700: {path}")
    return True


def check_space(dest, incoming, reserve_mib):
    filesystem = dest
    while not filesystem.exists():
        filesystem = filesystem.parent
    free = shutil.disk_usage(filesystem).free
    required = incoming + reserve_mib * MIB
    if free < required:
        raise BackupError(f"insufficient free space: {free} bytes free, {required} required "
                          f"({incoming} incoming + {reserve_mib} MiB reserve); "
                          "free space or choose another destination")
    return free


@contextmanager
def locked_destination(dest):
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    private_directory(dest)
    if IS_WINDOWS:
        lock = dest / ".lock"
        entry_info(lock)
        fd = os.open(lock, os.O_CREAT | os.O_RDWR)
    else:
        fd = os.open(dest, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            if IS_WINDOWS:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (BlockingIOError, PermissionError) as exc:
            raise BackupError("another backup is running for this destination") from exc
        yield
    finally:
        os.close(fd)


def utc_now():
    return datetime.now(timezone.utc)


def generation_time(generation):
    return datetime.strptime(generation, GENERATION_FORMAT).replace(tzinfo=timezone.utc)


def latest_pointer(path):
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode):
        value = os.readlink(path)
    elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 128:
        with path.open("rb") as stream:
            value = stream.read(128).decode("utf-8").strip()
    else:
        raise BackupError("invalid latest pointer")
    if not re.fullmatch("generations/" + GENERATION_NAME.pattern, value):
        raise BackupError("invalid latest pointer (expected generations/<timestamp>)")
    return Path(value)


def latest_status(dest):
    if not private_directory(dest):
        return None
    try:
        target = latest_pointer(dest / "latest")
    except FileNotFoundError:
        return None
    published = dest / target
    if not private_directory(dest / "generations") or not private_directory(published):
        raise BackupError("latest does not point to a private generation directory")
    try:
        manifest = json.loads((published / "manifest.json").read_text(encoding="utf-8"))
        entries = manifest["databases"]
        if not entries or any(entry["status"] != "verified" for entry in entries):
            raise ValueError("missing verified databases")
        return {
            "generation": target.name,
            "timestamp": manifest["timestamp"],
            "age_seconds": max(0, int((utc_now() - datetime.fromisoformat(manifest["timestamp"])).total_seconds())),
            "verified_count": len(entries),
            "size_bytes": sum(entry["size_bytes"] for entry in entries),
            "source_labels": sorted({entry["label"] for entry in entries}),
        }
    except (KeyError, TypeError, ValueError) as exc:
        raise BackupError(f"invalid latest manifest: {exc}") from exc


def sync_path(path):
    if IS_WINDOWS and path.is_dir():
        return
    fd = os.open(path, os.O_RDWR if IS_WINDOWS else os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def copy_database(source, target):
    deadline = time.monotonic() + 30

    def backoff(status, _remaining, _total):
        if status != sqlite3.SQLITE_DONE and time.monotonic() >= deadline:
            raise BackupError("online backup stalled; try again when the source is less busy")

    source_size(source)  # Recheck after preflight; earlier databases may have taken time to copy.
    target.touch(mode=0o600, exist_ok=False)
    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as reader:
        with closing(sqlite3.connect(target)) as writer:
            # One backup step gives SQLite a stable read snapshot even under sustained writes.
            reader.backup(writer, progress=backoff)
            mode, = writer.execute("PRAGMA journal_mode=DELETE").fetchone()
            if mode != "delete":
                raise BackupError("staged database could not leave WAL mode")


def verify_database(target):
    with closing(sqlite3.connect(target.as_uri() + "?mode=ro", uri=True)) as snapshot:
        if snapshot.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise BackupError("staged database failed SQLite integrity_check")
    digest = hashlib.sha256()
    with target.open("rb") as stream:
        for chunk in iter(lambda: stream.read(MIB), b""):
            digest.update(chunk)
    sync_path(target)
    return {"size_bytes": target.stat().st_size, "sha256": digest.hexdigest()}


def stage_databases(staging, sources):
    entries = []
    for i, (label, source) in enumerate(sources.items(), 1):
        target = staging / f"{i:04d}.db"
        try:
            copy_database(source, target)
            verified = verify_database(target)
        except (OSError, BackupError, sqlite3.Error) as exc:
            raise BackupError(f"source {label!r}: {exc}") from exc
        binding = str(source.resolve(strict=True)).lower().encode("utf-8") if IS_WINDOWS else os.fsencode(source)
        source_path_sha256 = hashlib.sha256(binding).hexdigest()
        entries.append({"label": label, "source_path_sha256": source_path_sha256,
                        "file": target.name, "status": "verified", **verified})
    return entries


def published_generations(generations):
    return sorted(path for path in generations.iterdir()
                  if GENERATION_NAME.fullmatch(path.name) and private_directory(path))


def publish(dest, generations, pending, entries):
    finished = utc_now()
    timestamp = finished.isoformat()
    if generations:
        # Keep retention in publication order even if the wall clock went backward.
        finished = max(finished, generation_time(generations[-1].name) + timedelta(microseconds=1))
    name = finished.strftime(GENERATION_FORMAT)
    staged = pending / "generation"
    manifest = {"timestamp": timestamp, "consistency": CONSISTENCY, "databases": entries}
    receipt = staged / "manifest.json"
    receipt.write_text(json.dumps(manifest, separators=(",", ":")) + "\n", encoding="utf-8")
    sync_path(receipt)
    pointer = pending / "latest"
    if IS_WINDOWS:
        pointer.write_bytes(f"generations/{name}\n".encode("ascii"))
        sync_path(pointer)
    else:
        pointer.symlink_to(Path("generations") / name)
    final = dest / "generations" / name
    sync_path(staged)
    try:
        os.replace(staged, final)
        sync_path(final.parent)
        os.replace(pointer, dest / "latest")
    except (OSError, KeyboardInterrupt):
        # If the pointer was not moved, remove only this run's unreferenced generation.
        if not staged.exists() and os.path.lexists(pointer):
            shutil.rmtree(final)
        raise
    sync_path(dest)
    return {"generation": name, "timestamp": timestamp, "age_seconds": 0,
            "verified_count": len(entries), "size_bytes": sum(entry["size_bytes"] for entry in entries)}


def check_source_labels(last, sources, allow_missing):
    missing = sorted(set(last["source_labels"]).difference(sources))
    if missing and not allow_missing:
        labels = ", ".join(repr(label) for label in missing)
        raise BackupError(f"missing previously backed-up sources: {labels}; restore them or use "
                          "--allow-missing-sources if intentionally removed")


def rotate(args, dest, sources, incoming):
    with locked_destination(dest):
        last = latest_status(dest)  # Do not replace an invalid or unrelated latest entry.
        if last is not None:
            check_source_labels(last, sources, args.allow_missing_sources)
            if last["age_seconds"] < args.min_interval_hours * 3600:
                return {**last, "skipped": True,
                        "reason": f"latest backup is younger than {args.min_interval_hours} hours"}
        check_space(dest, incoming, args.min_free_mb)
        directory = dest / "generations"
        directory.mkdir(mode=0o700, exist_ok=True)
        private_directory(directory)
        if directory.stat().st_dev != dest.stat().st_dev:
            raise BackupError("generations and destination must be on the same filesystem")
        old = published_generations(directory)
        with tempfile.TemporaryDirectory(prefix=".staging-", dir=dest) as scratch:
            pending = Path(scratch)
            staged = pending / "generation"
            staged.mkdir(mode=0o700)
            result = publish(dest, old, pending, stage_databases(staged, sources))
        # Publication is already committed. A retention problem is a warning, not a failed backup.
        try:
            for expired in old[:max(0, len(old) + 1 - args.keep)]:
                shutil.rmtree(expired)
            sync_path(directory)
        except (OSError, KeyboardInterrupt) as exc:
            reason = str(exc) or "interrupted"
            result["warning"] = f"backup published, but retention cleanup failed: {reason}"
        return result


def describe_status(result):
    if result is None:
        return "No published backup."
    return (f"Generation {result['generation']}, age {result['age_seconds']}s, "
            f"{result['verified_count']} verified DB(s), {result['size_bytes']} bytes.")


def report_failure(args, dest, exc):
    hint = ("For a source access error, use the existing Hermes/container UID with read access "
            "to the DB and SQLite sidecars. Do not chmod or chown the source.")
    report = {"ok": False, "error": str(exc), "hint": hint, "last_good": None}
    try:
        report["last_good"] = latest_status(dest)
    except (OSError, BackupError, ValueError) as status_error:
        report["status_error"] = str(status_error)
    if args.json:
        print(json.dumps(report))
    else:
        status = report.get("status_error")
        last_good = f"status unavailable: {status}" if status else describe_status(report["last_good"])
        print(f"Backup error: {exc}\n{hint}\nLast good: {last_good}", file=sys.stderr)


def backup_or_preview(args, dest):
    sources, incoming = discover_sources(args)
    if any(dest in source.parents for source in sources.values()):
        raise BackupError("destination must not contain any source database")
    if not args.dry_run:
        return rotate(args, dest, sources, incoming)
    free = check_space(dest, incoming, args.min_free_mb)
    return {"sources": list(sources), "incoming_bytes": incoming,
            "free_bytes": free, "reserve_bytes": args.min_free_mb * MIB}


def interrupt(_signum, _frame):
    raise KeyboardInterrupt


def main():
    args = parse_args()
    if not IS_WINDOWS:
        os.umask(0o077)
        signal.signal(signal.SIGTERM, interrupt)
    dest = args.dest.expanduser().absolute()
    try:
        private_directory(dest)
        dest = dest.resolve()
        if args.status:
            result = latest_status(dest)
            if result is None:
                raise BackupError("no published backup")
        else:
            result = backup_or_preview(args, dest)
    except (OSError, BackupError, ValueError, RuntimeError, KeyboardInterrupt) as exc:
        report_failure(args, dest, exc if not isinstance(exc, KeyboardInterrupt) else "interrupted")
        return 1
    if args.json:
        print(json.dumps({"ok": True, **result}))
    elif args.dry_run:
        print(f"Dry run: {len(result['sources'])} DB(s), {result['incoming_bytes']} incoming bytes, "
              f"{result['free_bytes']} free bytes (need {args.min_free_mb} MiB reserve); no backup written.")
    else:
        if result.get("skipped"):
            print(f"Skipped: {result['reason']}.")
        print(describe_status(result))
        if "warning" in result:
            print(result["warning"], file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
