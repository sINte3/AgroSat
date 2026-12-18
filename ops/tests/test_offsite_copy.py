"""send_offsite: sealed backups are zipped, encrypted, de-duplicated and pruned (offline, fake encryptor)."""
from __future__ import annotations

import importlib.util
import shutil
import subprocess
from pathlib import Path
import zipfile

import pytest

SPEC = importlib.util.spec_from_file_location(
    "send_offsite", Path(__file__).resolve().parents[1] / "database" / "send_offsite.py")
offsite = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(offsite)


def fake_encrypt(source: Path, target: Path) -> None:
    target.write_bytes(b"ENCRYPTED:" + source.read_bytes())


def make_backup(root: Path, stamp: str) -> Path:
    directory = root / f"agrosat-{stamp}-scheduled-abc123"
    directory.mkdir(parents=True)
    (directory / "metadata.json").write_text("{}", encoding="utf-8")
    (directory / "dump.custom").write_bytes(b"data-" + stamp.encode())
    return directory


def test_sends_new_backups_once_and_marks_newest_offsite(tmp_path):
    root, dest = tmp_path / "root", tmp_path / "dest"
    dest.mkdir()
    make_backup(root, "20261201T010000Z")
    first = offsite.send(root, dest, fake_encrypt, keep=30)
    assert first["newest_is_offsite"] and len(first["sent"]) == 1
    again = offsite.send(root, dest, fake_encrypt, keep=30)
    assert again["sent"] == [] and again["newest_is_offsite"]
    make_backup(root, "20261202T010000Z")
    assert [s["backup_id"] for s in offsite.send(root, dest, fake_encrypt, keep=30)["sent"]] == [
        "agrosat-20261202T010000Z-scheduled-abc123"]


def test_encrypted_file_holds_the_whole_backup_and_has_a_checksum(tmp_path):
    root, dest = tmp_path / "root", tmp_path / "dest"
    dest.mkdir()
    made = make_backup(root, "20261201T010000Z")
    offsite.send(root, dest, fake_encrypt, keep=30)
    final = dest / f"{made.name}.zip.age"
    plain = tmp_path / "plain.zip"
    plain.write_bytes(final.read_bytes()[len(b"ENCRYPTED:"):])
    with zipfile.ZipFile(plain) as archive:
        assert sorted(archive.namelist()) == ["dump.custom", "metadata.json"]
    assert (dest / f"{made.name}.zip.age.sha256").read_text().strip() == offsite.sha256_file(final)


def test_prune_keeps_only_the_newest(tmp_path):
    root, dest = tmp_path / "root", tmp_path / "dest"
    dest.mkdir()
    for day in range(1, 6):
        make_backup(root, f"2026120{day}T010000Z")
        offsite.send(root, dest, fake_encrypt, keep=3)
    left = sorted(p.name for p in dest.glob("*.zip.age"))
    assert len(left) == 3 and left[-1].startswith("agrosat-20261205")
    assert not list(dest.glob("*.sha256")) or all((dest / (n + ".sha256")).exists() for n in left)


def test_failed_encryption_is_reported_and_leaves_no_partial_file(tmp_path):
    root, dest = tmp_path / "root", tmp_path / "dest"
    dest.mkdir()
    make_backup(root, "20261201T010000Z")

    def broken(source, target):
        target.write_bytes(b"")  # age died halfway

    with pytest.raises(RuntimeError):
        offsite.send(root, dest, broken, keep=30)
    assert not list(dest.glob("*.zip.age"))


def test_no_sealed_backup_is_an_error(tmp_path):
    (tmp_path / "root").mkdir()
    (tmp_path / "dest").mkdir()
    with pytest.raises(RuntimeError):
        offsite.send(tmp_path / "root", tmp_path / "dest", fake_encrypt, keep=30)


@pytest.mark.skipif(shutil.which("age") is None or shutil.which("age-keygen") is None, reason="age not installed")
def test_real_age_round_trip_only_the_private_key_opens_it(tmp_path):
    key = tmp_path / "key.txt"
    subprocess.run(["age-keygen", "-o", str(key)], check=True, capture_output=True)
    public = [l for l in subprocess.run(["age-keygen", "-y", str(key)], capture_output=True, text=True,
                                        check=True).stdout.split() if l.startswith("age1")][0]
    root, dest = tmp_path / "root", tmp_path / "dest"
    dest.mkdir()
    made = make_backup(root, "20261201T010000Z")
    recipients = tmp_path / "recipient.txt"
    recipients.write_text(public + "\n", encoding="utf-8")
    assert offsite.main(["--backup-root", str(root), "--recipients-file", str(recipients), "--destination", str(dest)]) == 0
    out = tmp_path / "back.zip"
    subprocess.run(["age", "-d", "-i", str(key), "-o", str(out), str(dest / f"{made.name}.zip.age")], check=True)
    with zipfile.ZipFile(out) as archive:
        assert archive.read("dump.custom") == b"data-20261201T010000Z"
    other = tmp_path / "other.txt"
    subprocess.run(["age-keygen", "-o", str(other)], check=True, capture_output=True)
    wrong = subprocess.run(["age", "-d", "-i", str(other), "-o", str(tmp_path / "x"), str(dest / f"{made.name}.zip.age")],
                           capture_output=True)
    assert wrong.returncode != 0


def test_a_secret_key_file_is_refused_as_recipients(tmp_path):
    (tmp_path / "root").mkdir()
    (tmp_path / "dest").mkdir()
    bad = tmp_path / "bad.txt"
    bad.write_text("AGE-SECRET-KEY-1ABCDEF\n", encoding="utf-8")
    assert offsite.main(["--backup-root", str(tmp_path / "root"), "--recipients-file", str(bad),
                         "--destination", str(tmp_path / "dest")]) == 2


def test_cloud_push_failure_fails_the_run_and_success_is_reported(tmp_path, monkeypatch):
    root, dest = tmp_path / "root", tmp_path / "dest"
    dest.mkdir()
    make_backup(root, "20261201T010000Z")
    recipients = tmp_path / "r.txt"
    recipients.write_text("age1" + "x" * 60 + "\n", encoding="utf-8")
    monkeypatch.setattr(offsite, "age_encrypt", lambda exe, file: fake_encrypt)
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 1 if "bad:" in cmd[3] else 0, "", "boom")

    monkeypatch.setattr(offsite.subprocess, "run", fake_run)
    base = ["--backup-root", str(root), "--recipients-file", str(recipients), "--destination", str(dest)]
    assert offsite.main(base + ["--rclone-remote", "gdrive:AgroSat_backups"]) == 0
    assert "--max-delete" in calls[0] and calls[0][1] == "sync"
    assert offsite.main(base + ["--rclone-remote", "bad:x"]) == 3
