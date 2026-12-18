"""One-command release for the AgroSat production server (TASK_290).

Wraps the tested control plane (Invoke-AgroSatControlPlane.py: staged build, pre-release
backup, migration, health check, automatic rollback) so nobody types its 17 arguments.

    python Deploy-AgroSat.py --ref task/278-stage0-integration            # CHECK ONLY, changes nothing
    python Deploy-AgroSat.py --ref task/278-stage0-integration --apply    # asks to type ДА, then deploys

What it does by itself: fetch the ref, find the running release (from /health/ready), preview the
database migration against a throwaway checkout, write the authorization file outside every
release tree, run the controller, then re-point the off-site backup job at the new release and
check health. A migration is run only when the owner types МИГРАЦИЯ; an irreversible one is refused
here and must be done by hand with a restore plan.

Python standard library only. Run it with the CURRENT release's venv python.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

RELEASE_ROOT = Path(r"C:\AgroSat_releases\PROGRAM_R3")
CONTROL_ROOT = Path(r"C:\AgroSat_runtime\PROGRAM_R3\control")
ENV_FILE = Path(r"C:\AgroSat\backend\.env")
OPS_ROOT = Path(r"C:\AgroSat_ops")
BACKUP_POLICY = OPS_ROOT / "policies" / "agrosat-production-database-backup-policy.json"
OFFSITE_CMD = OPS_ROOT / "run_offsite.cmd"
HEALTH_URL = "http://127.0.0.1:8000/health/ready"
DATABASE = "agrosat"
SHA = re.compile(r"^[0-9a-f]{40}$")


class Stop(Exception):
    """A readable reason to stop; nothing has been changed when this is raised before --apply."""


def run(command: list[str], *, check: bool = True) -> subprocess.CompletedProcess:
    try:
        done = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace")
    except OSError as error:
        raise Stop(f"не удалось запустить {command[0]}: {error}")
    if check and done.returncode != 0:
        raise Stop(f"команда завершилась с ошибкой ({done.returncode}): {' '.join(command[:4])} ...\n"
                   f"{(done.stdout or '')[-600:]}\n{(done.stderr or '')[-600:]}")
    return done


def health_revision(http: Callable[[str], dict], attempts: int = 1, pause: float = 5.0) -> str:
    last: Exception | None = None
    for attempt in range(attempts):
        try:
            sha = str(http(HEALTH_URL).get("release_revision", ""))
            break
        except (OSError, ValueError) as error:  # URLError/HTTPError/timeout are OSError
            last = error
            if attempt + 1 < attempts:
                time.sleep(pause)
    else:
        raise Stop(f"сайт не отвечает на {HEALTH_URL}: {last}")
    if not SHA.match(sha):
        raise Stop("не удалось определить текущую версию: /health/ready не вернул 40-значный release_revision")
    return sha


def http_json(url: str) -> dict:
    with urllib.request.urlopen(url, timeout=10) as response:
        return json.loads(response.read().decode("utf-8"))


def controller_json(runner, python: Path, script: Path, *args: str) -> dict:
    done = runner([str(python), "-B", str(script), *args], check=False)
    try:
        document = {"_exit": done.returncode, **json.loads(done.stdout)}
    except ValueError:
        raise Stop(f"контроллер вернул не JSON (код {done.returncode}):\n{(done.stdout or done.stderr)[-800:]}")
    if document.get("status") == "FAIL" and document.get("error"):
        error = document["error"]
        raise Stop(f"контроллер отказал ДО изменений: {error.get('code', error)} {error.get('message', '')}".strip())
    return document


def resolve_candidate(runner, repository: Path, ref: str) -> str:
    runner(["git", "-C", str(repository), "fetch", "origin", "--tags", "--prune"])
    for candidate in (f"origin/{ref}", ref):
        done = runner(["git", "-C", str(repository), "rev-parse", "--verify", f"{candidate}^{{commit}}"], check=False)
        if done.returncode == 0 and SHA.match(done.stdout.strip()):
            return done.stdout.strip()
    raise Stop(f"не найдена версия «{ref}» в GitHub (ветка, метка или полный номер коммита)")


def migration_preview(runner, repository: Path, candidate: str, python: Path, script: Path) -> dict:
    """What the database needs, computed against a throwaway checkout of the candidate."""
    tree = OPS_ROOT / "worktrees" / candidate[:12]
    shutil.rmtree(tree, ignore_errors=True)  # a leftover from a crashed preview
    runner(["git", "-C", str(repository), "worktree", "prune"], check=False)
    runner(["git", "-C", str(repository), "worktree", "add", "--detach", str(tree), candidate])
    try:
        return controller_json(runner, python, script, "migration-plan", "--python", str(python),
                               "--backend", str(tree / "backend"), "--env-file", str(ENV_FILE), "--database", DATABASE)
    finally:
        shutil.rmtree(tree, ignore_errors=True)
        runner(["git", "-C", str(repository), "worktree", "prune"], check=False)


def describe(current: str, candidate: str, plan: dict) -> str:
    inner = plan.get("plan", {})
    lines = [f"Сейчас работает версия:  {current[:12]}", f"Будет выкачена версия:   {candidate[:12]}"]
    status = inner.get("status")
    if status == "noop":
        lines.append("База данных:             изменений схемы нет")
    elif status == "upgrade":
        steps = ", ".join(f"{s['revision']} ({s['classification']})" for s in inner["steps"])
        lines.append(f"База данных:             НУЖНА МИГРАЦИЯ {inner['db_revision_before']} -> {inner['target_revision']}: {steps}")
    else:
        lines.append(f"База данных:             ВЫКАТКА БЛОКИРОВАНА ({inner.get('reason', status)})")
    return "\n".join(lines)


def deploy(argv: list[str] | None = None, *, runner=run, ask=input, http=http_json, now=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--ref", required=True, help="ветка, метка или полный SHA из GitHub")
    parser.add_argument("--apply", action="store_true", help="выкатывать (без него — только проверка)")
    parser.add_argument("--repository", type=Path, default=Path(r"C:\AgroSat"))
    parser.add_argument("--operator", default="owner")
    args = parser.parse_args(argv)
    try:
        current = health_revision(http)
        candidate = resolve_candidate(runner, args.repository, args.ref)
        if candidate == current:
            print("Эта версия уже работает. Выкатывать нечего.")
            return 0
        python = RELEASE_ROOT / current / "backend" / "venv" / "Scripts" / "python.exe"
        script = RELEASE_ROOT / current / "ops" / "release" / "Invoke-AgroSatControlPlane.py"
        if not python.is_file() or not script.is_file():
            raise Stop(f"не найдена текущая версия на диске: {RELEASE_ROOT / current}")
        tasks = controller_json(runner, python, script, "tasks", "--mode", "production")
        if tasks.get("status") != "PASS":
            raise Stop("задачи Планировщика не в ожидаемом состоянии; контроллер сообщает: "
                       + json.dumps(tasks.get("tasks", tasks), ensure_ascii=False)[:600])
        if not BACKUP_POLICY.is_file():
            raise Stop(f"не найден файл настроек копии базы: {BACKUP_POLICY} (выкатка делает копию перед изменениями)")
        plan = migration_preview(runner, args.repository, candidate, python, script)
        print(describe(current, candidate, plan))
        inner = plan.get("plan", {})
        status = inner.get("status")
        if status not in ("noop", "upgrade"):
            raise Stop("выкатка невозможна: " + str(inner.get("reason", status)))
        migrate = status == "upgrade"
        if migrate and not inner.get("automatic_downgrade_allowed"):
            raise Stop("миграция необратима автоматически (rollback_classification="
                       f"{inner.get('rollback_classification')}); такую выкатку делаем вручную по плану с копией базы")
        if not args.apply:
            print("\nПроверка завершена, ничего не изменено. Для выкатки добавьте --apply.")
            return 0
        if ask("\nДля выкатки введите ДА: ").strip() != "ДА":
            print("Отменено, ничего не изменено.")
            return 1
        if migrate and ask("Выкатка меняет схему БД. Введите МИГРАЦИЯ: ").strip() != "МИГРАЦИЯ":
            print("Отменено, ничего не изменено.")
            return 1
        stamp = (now or datetime.now(timezone.utc)).strftime("%Y%m%d%H%M")
        release_id = f"R{stamp}-{candidate[:8]}"
        auth = OPS_ROOT / "authorizations" / f"{release_id}.json"
        auth.parent.mkdir(parents=True, exist_ok=True)
        extra = ["--migration-from", inner["db_revision_before"], "--migration-to", inner["target_revision"],
                 "--database-rollback-strategy", "downgrade_reversible_only"] if migrate else []
        made = controller_json(runner, python, script, "authorize", "--operation", "release", "--release-id", release_id,
                               "--candidate", candidate, "--expected-current", current, "--database", DATABASE,
                               "--output", str(auth), "--authorized-by", args.operator, "--valid-hours", "2", *extra)
        if made.get("status") != "PASS":
            raise Stop("не удалось создать разрешение: " + json.dumps(made, ensure_ascii=False)[:500])
        result = controller_json(runner, python, script, "release", "--mode", "production", "--release-id", release_id,
                                 "--candidate", candidate, "--expected-current", current, "--authorization", str(auth),
                                 "--authorization-sha256", made["sha256"], "--repository", str(args.repository),
                                 "--backup-policy", str(BACKUP_POLICY))
        if result.get("status") != "PASS":
            print("ВЫКАТКА НЕ ЗАВЕРШЕНА. Откат:", result.get("rollback_result"), "| состояние:", result.get("state"))
            print("Проверьте сайт; пришлите этот текст координатору.")
            return 3
        _repoint_offsite(candidate)  # before the health check: the release is live either way
        after = health_revision(http, attempts=6, pause=5.0)
        if after != candidate:
            raise Stop(f"контроллер сообщил PASS, но сайт отвечает версией {after[:12]} вместо {candidate[:12]}")
        print(f"ГОТОВО. Работает версия {candidate[:12]}. Предыдущая ({current[:12]}) сохранена для отката.")
        print("Если на сайте что-то не так — пришлите это сообщение; ручной откат делается командой "
              "rollback контроллера (предыдущая версия лежит на диске).")
        return 0
    except Stop as stop:
        print("ОСТАНОВЛЕНО:", stop)
        return 2
    except (KeyboardInterrupt, EOFError):
        print("\nПрервано. Если выкатка уже началась, не запускайте новую: пришлите состояние координатору.")
        return 1


def _repoint_offsite(new: str) -> None:
    """The off-site backup job runs python from a release directory; keep it pointing at the live one."""
    if not OFFSITE_CMD.is_file():
        print("ВНИМАНИЕ: не найден", OFFSITE_CMD, "— проверьте задачу отправки копий вручную.")
        return
    text = OFFSITE_CMD.read_text(encoding="ascii")
    updated, count = re.subn(r"(PROGRAM_R3[\\/])[0-9a-f]{40}", lambda m: m.group(1) + new, text)
    if count == 0:
        print("ВНИМАНИЕ: в", OFFSITE_CMD, "не найден путь к версии — проверьте задачу отправки копий вручную.")
    elif updated != text:
        OFFSITE_CMD.write_text(updated, encoding="ascii")


if __name__ == "__main__":
    sys.exit(deploy())
