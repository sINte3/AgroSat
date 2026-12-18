"""Encrypt the newest database backups with `age` and drop them in a sync folder (TASK_287).

Runs after the scheduled backup (ops/release/controlplane/backup.py). The server only holds
the PUBLIC recipient key (age1...), so a stolen copy cannot be opened; the private key lives
with the owner. Destination is normally a Google Drive for desktop folder, which syncs it off the host.

    python send_offsite.py --backup-root D:\\AgroSat_backups --recipients-file C:\\AgroSat_ops\\backup-recipient.txt \\
        --destination "G:\\My Drive\\AgroSat_backups" [--age-exe C:\\Tools\\age\\age.exe] [--keep 30]

Exit 0: every sealed backup newer than the last sent one is now encrypted in the destination.
Exit 2: bad arguments. Exit 3: nothing to send, an encryption failure or a failed cloud push (rclone) (the run is not green).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable

SUFFIX = ".zip.age"
MAX_PER_RUN = 3


def sealed_backups(backup_root: Path) -> list[Path]:
    """Sealed (validated) backups, oldest first: directories holding metadata.json."""
    found = [d for d in backup_root.iterdir()
             if d.is_dir() and not d.name.startswith(".") and (d / "metadata.json").is_file()]
    return sorted(found, key=lambda d: d.name.split("-")[-3] if d.name.count("-") >= 3 else d.name)


def _final_files(destination: Path):
    return [p for p in destination.glob(f"*{SUFFIX}") if not p.name.startswith(".")]


def sent_ids(destination: Path) -> set[str]:
    return {p.name[: -len(SUFFIX)] for p in _final_files(destination)}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def age_encrypt(age_exe: str, recipients_file: Path) -> Callable[[Path, Path], None]:
    def run(source: Path, target: Path) -> None:
        completed = subprocess.run([age_exe, "-R", str(recipients_file), "-o", str(target), str(source)],
                                   capture_output=True, text=True)
        if completed.returncode != 0:
            raise RuntimeError(f"age failed: {completed.stderr.strip()[:300]}")
    return run


def prune(destination: Path, keep: int) -> list[str]:
    files = sorted(_final_files(destination), key=lambda p: p.name)
    removed = []
    for old in files[: max(0, len(files) - keep)]:
        old.unlink()
        side = old.with_name(old.name + ".sha256")
        if side.exists():
            side.unlink()
        removed.append(old.name)
    return removed


def send(backup_root: Path, destination: Path, encrypt: Callable[[Path, Path], None], keep: int) -> dict:
    sealed = sealed_backups(backup_root)
    if not sealed:
        raise RuntimeError("no sealed backup found in backup root")
    done = sent_ids(destination)
    pending = [d for d in sealed if d.name not in done][-MAX_PER_RUN:]
    sent = []
    for directory in pending:
        with tempfile.TemporaryDirectory(dir=destination) as work:  # same volume as the output, never the system temp
            archive = Path(shutil.make_archive(str(Path(work) / directory.name), "zip", directory))
            staging = destination / f".incoming-{directory.name}{SUFFIX}"
            try:
                encrypt(archive, staging)
                if not staging.is_file() or staging.stat().st_size == 0:
                    raise RuntimeError(f"encrypted file missing or empty for {directory.name}")
            except Exception:
                staging.unlink(missing_ok=True)
                raise
            final = destination / f"{directory.name}{SUFFIX}"
            os.replace(staging, final)
            final.with_name(final.name + ".sha256").write_text(sha256_file(final) + "\n", encoding="utf-8")
            sent.append({"backup_id": directory.name, "bytes": final.stat().st_size})
    newest = sealed[-1].name
    return {"sent": sent, "newest_backup": newest,
            "newest_is_offsite": newest in sent_ids(destination), "pruned": prune(destination, keep)}


def push_with_rclone(rclone_exe: str, folder: Path, remote: str) -> None:
    """Mirror the encrypted folder to the cloud. Only encrypted files are included; --max-delete
    stops a bug from wiping the cloud copy."""
    completed = subprocess.run(
        [rclone_exe, "sync", str(folder), remote, "--exclude", ".incoming-*", "--include", "*.zip.age", "--include", "*.zip.age.sha256",
         "--max-delete", "5", "--retries", "3"], capture_output=True, text=True)
    if completed.returncode != 0:
        raise RuntimeError(f"rclone failed: {(completed.stderr or completed.stdout).strip()[-300:]}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--backup-root", required=True, type=Path)
    parser.add_argument("--recipients-file", required=True, type=Path,
                        help="text file with the age PUBLIC key (starts with age1); not secret")
    parser.add_argument("--destination", required=True, type=Path)
    parser.add_argument("--age-exe", default="age")
    parser.add_argument("--rclone-exe", default="rclone")
    parser.add_argument("--rclone-remote", default=None,
                        help="e.g. gdrive:AgroSat_backups; when set, the encrypted folder is mirrored there")
    parser.add_argument("--keep", type=int, default=30)
    args = parser.parse_args(argv)
    if not args.recipients_file.is_file():
        print("ERROR: --recipients-file does not exist", file=sys.stderr)
        return 2
    keys = [l.strip() for l in args.recipients_file.read_text(encoding="utf-8-sig").splitlines() if l.strip()]
    if not keys or not all(k.startswith("age1") for k in keys):
        print("ERROR: recipients file must hold only age public keys (age1...), never a secret key", file=sys.stderr)
        return 2
    if not args.backup_root.is_dir() or not args.destination.is_dir():
        print("ERROR: backup root and destination must be existing folders", file=sys.stderr)
        return 2
    if args.destination.resolve() == args.backup_root.resolve() or args.backup_root.resolve() in args.destination.resolve().parents:
        print("ERROR: destination must be outside the backup root", file=sys.stderr)
        return 2
    try:
        result = send(args.backup_root, args.destination, age_encrypt(args.age_exe, args.recipients_file), max(3, args.keep))
    except Exception as error:  # noqa: BLE001 - report and fail the scheduled run
        print(json.dumps({"ok": False, "error": str(error)}), file=sys.stderr)
        return 3
    if args.rclone_remote:
        try:
            push_with_rclone(args.rclone_exe, args.destination, args.rclone_remote)
            result["cloud"] = args.rclone_remote
        except Exception as error:  # noqa: BLE001
            print(json.dumps({"ok": False, "error": str(error)}), file=sys.stderr)
            return 3
    print(json.dumps({"ok": result["newest_is_offsite"], **result}))
    return 0 if result["newest_is_offsite"] else 3


if __name__ == "__main__":
    raise SystemExit(main())
