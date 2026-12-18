"""Deploy-AgroSat.py: plans, confirmations and command building (offline, fake runner)."""
from __future__ import annotations

import importlib.util
import json
import subprocess
from pathlib import Path

import pytest

SPEC = importlib.util.spec_from_file_location(
    "deploy_agrosat", Path(__file__).resolve().parents[1] / "release" / "Deploy-AgroSat.py")
deploy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(deploy)

CURRENT, CANDIDATE = "a" * 40, "b" * 40


class Fake:
    """Records every command; answers git and controller calls like the real programs."""

    def __init__(self, plan, release_status="PASS"):
        self.calls, self.plan, self.release_status = [], plan, release_status

    def __call__(self, command, check=True):
        self.calls.append(command)
        text = " ".join(map(str, command))
        if command[0] == "git" and "rev-parse" in command:
            return subprocess.CompletedProcess(command, 0, CANDIDATE + "\n", "")
        if command[0] == "git":
            return subprocess.CompletedProcess(command, 0, "", "")
        verb = next((v for v in ("tasks", "migration-plan", "authorize", "release") if v in command), None)
        out = {"tasks": {"status": "PASS", "tasks": {}},
               "migration-plan": {"status": "PASS", "plan": self.plan},
               "authorize": {"status": "PASS", "sha256": "c" * 64},
               "release": {"status": self.release_status, "rollback_result": "rolled_back", "state": "x"}}[verb]
        return subprocess.CompletedProcess(command, 0, json.dumps(out), "")

    def verbs(self):
        return [next((v for v in ("tasks", "migration-plan", "authorize", "release") if v in c), c[0])
                for c in self.calls]


@pytest.fixture()
def server(tmp_path, monkeypatch):
    release = tmp_path / "rel" / CURRENT
    (release / "backend" / "venv" / "Scripts").mkdir(parents=True)
    (release / "backend" / "venv" / "Scripts" / "python.exe").write_text("")
    (release / "ops" / "release").mkdir(parents=True)
    (release / "ops" / "release" / "Invoke-AgroSatControlPlane.py").write_text("")
    monkeypatch.setattr(deploy, "RELEASE_ROOT", tmp_path / "rel")
    monkeypatch.setattr(deploy, "OPS_ROOT", tmp_path / "ops")
    monkeypatch.setattr(deploy, "OFFSITE_CMD", tmp_path / "ops" / "run_offsite.cmd")
    (tmp_path / "ops").mkdir()
    (tmp_path / "ops" / "run_offsite.cmd").write_text(f"python {CURRENT}\\x", encoding="ascii")
    return tmp_path


def health(sequence):
    answers = iter(sequence)
    return lambda url: {"release_revision": next(answers)}


NOOP = {"status": "noop", "reason": "database_at_candidate_head", "db_revision_before": "r1", "target_revision": "r1"}
UPGRADE = {"status": "upgrade", "db_revision_before": "r1", "target_revision": "r2", "steps": [
    {"revision": "r2", "classification": "reversible_without_data_loss"}], "automatic_downgrade_allowed": True}


def test_check_only_changes_nothing(server, capsys):
    fake = Fake(NOOP)
    assert deploy.deploy(["--ref", "x"], runner=fake, http=health([CURRENT])) == 0
    assert "authorize" not in fake.verbs() and "release" not in fake.verbs()
    assert "ничего не изменено" in capsys.readouterr().out


def test_wrong_confirmation_cancels(server):
    fake = Fake(NOOP)
    assert deploy.deploy(["--ref", "x", "--apply"], runner=fake, http=health([CURRENT]), ask=lambda _: "да, давай") == 1
    assert "release" not in fake.verbs()


def test_apply_runs_controller_with_hash_and_repoints_offsite(server):
    fake = Fake(NOOP)
    code = deploy.deploy(["--ref", "x", "--apply"], runner=fake, http=health([CURRENT, CANDIDATE]), ask=lambda _: "ДА")
    assert code == 0
    release = next(c for c in fake.calls if "release" in c and "--mode" in c)
    assert release[release.index("--authorization-sha256") + 1] == "c" * 64
    assert release[release.index("--candidate") + 1] == CANDIDATE
    assert release[release.index("--expected-current") + 1] == CURRENT
    assert CANDIDATE in (server / "ops" / "run_offsite.cmd").read_text(encoding="ascii")


def test_migration_needs_the_second_confirmation(server):
    fake = Fake(UPGRADE)
    answers = iter(["ДА", "нет"])
    assert deploy.deploy(["--ref", "x", "--apply"], runner=fake, http=health([CURRENT]), ask=lambda _: next(answers)) == 1
    assert "authorize" not in fake.verbs()
    answers = iter(["ДА", "МИГРАЦИЯ"])
    fake = Fake(UPGRADE)
    assert deploy.deploy(["--ref", "x", "--apply"], runner=fake, http=health([CURRENT, CANDIDATE]),
                         ask=lambda _: next(answers)) == 0
    auth = next(c for c in fake.calls if "authorize" in c)
    assert auth[auth.index("--migration-from") + 1] == "r1" and auth[auth.index("--migration-to") + 1] == "r2"


def test_irreversible_migration_is_refused_before_anything_is_authorized(server, capsys):
    plan = {**UPGRADE, "automatic_downgrade_allowed": False, "rollback_classification": "irreversible"}
    fake = Fake(plan)
    assert deploy.deploy(["--ref", "x", "--apply"], runner=fake, http=health([CURRENT]), ask=lambda _: "ДА") == 2
    assert "authorize" not in fake.verbs()
    assert "вручную" in capsys.readouterr().out


def test_blocked_plan_stops(server):
    fake = Fake({"status": "blocked", "reason": "migration_unclassified"})
    assert deploy.deploy(["--ref", "x"], runner=fake, http=health([CURRENT])) == 2


def test_controller_failure_is_reported_as_not_finished(server, capsys):
    fake = Fake(NOOP, release_status="ROLLED_BACK")
    assert deploy.deploy(["--ref", "x", "--apply"], runner=fake, http=health([CURRENT]), ask=lambda _: "ДА") == 3
    assert "НЕ ЗАВЕРШЕНА" in capsys.readouterr().out
    assert CANDIDATE not in (server / "ops" / "run_offsite.cmd").read_text(encoding="ascii")


def test_site_answering_with_the_old_version_after_pass_is_an_error(server):
    fake = Fake(NOOP)
    assert deploy.deploy(["--ref", "x", "--apply"], runner=fake, http=health([CURRENT, CURRENT]), ask=lambda _: "ДА") == 2


def test_already_running_version_is_a_noop(server):
    fake = Fake(NOOP)
    fake_candidate_is_current = lambda c, check=True: subprocess.CompletedProcess(c, 0, CURRENT + "\n", "")
    assert deploy.deploy(["--ref", "x"], runner=fake_candidate_is_current, http=health([CURRENT])) == 0
