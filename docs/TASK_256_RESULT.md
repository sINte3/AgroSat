# TASK_256 — Restore the CI test-only runtime security context: result

**Status: CONDITIONAL.** The CI-only `SECRET_KEY` fix is verified locally for its whole scope.
Two items are not:

* the Ubuntu runner of the PostgreSQL job could not be reproduced on this host: **INCOMPLETE**;
* GitHub Actions itself was not run, because pushing was not authorized: **`REMOTE_CI_NOT_RUN`**.

There is no `CI_GREEN` claim.

| Item | Value |
|---|---|
| Date | 2026-10-12 |
| Branch | `task/256-ci-test-runtime-security-context`, local only, not pushed |
| Worktree | `C:\AgroSat_worktrees\task_256` |
| Base | `7e20f08139895176f5c8fb748772d822c922f694` (TASK_255 report, local `task/255-satellite-index-persistence-correctness` tip). Parent `4e449f1df39aa36c5c81f81df3cdbc28a3309bd5`, then `6bf7106556daaa2836d41dbf5d253654efff5ef0` (TASK_253). `origin/main` `3bcbcab3db0386f4013bf54189186e3a4b0f9fc9` is an ancestor |
| Fix commit | `7ee3f29fb37804bf8e81a905a23dcc64232c9d42`: `.github/workflows/ci.yml`, `.github/workflows/postgres.yml`, `ops/tests/test_ci_contract.py` |
| Report commit | this file |
| Evidence | `C:\AgroSat_backups\TASK_256_CI_SECURITY_CONTEXT_20261012_191200` (sealed by `SHA256SUMS.txt`) |

## 1. Root cause

`backend/main.py:24` calls `config.validate_runtime_security()` when the module is imported. This
fail-fast check comes from TASK_154 (`872e328`). The `Settings` singleton takes `SECRET_KEY` from
the process environment or `backend/.env`. A GitHub runner has neither: `.env` is not tracked, and no
workflow set a key. So every test that imports `main` correctly fails closed:

* **Guards** (`ci.yml`, runs `37916737627`/`38040144757`, jobs `113774655655`/`114178582345`).
  - Step `No retired production mutation endpoint returns` fails: `1 failed, 136 passed`.
  - The failing test is `test_satellite_write_safety.py::CredentialAndFactoryTests::test_main_import_without_credentials` with `RuntimeError: SECRET_KEY is empty`.
  - Since TASK_230's final commit, every CI run failed the same way, so **`backend` and `ops` (`needs: guards`) have never run on GitHub**.
* **PostgreSQL** (`postgres.yml`, runs `37916738464`/`38040144758`, jobs `113774659170`/`114178582332`).
  - `test_task225_closed_loop_postgres.py` gives 12 failed, 2 passed, all `SECRET_KEY is empty` (raised by `from main import app` in `task225_support.py`).
  - The `set -e` loop stops there, so **12 of 16 PostgreSQL files have never run on GitHub**.
* **Backend**, if it had run without a key: collection is interrupted by 5 errors, all `SECRET_KEY is empty`.

**Why it was green locally.** This production host has a **Machine-scope `SECRET_KEY` environment
variable**. Only its presence was checked, by scope; the value was never read. Every earlier local
qualification inherited it silently, including the TASK_253/255 PostgreSQL helpers, which passed
`os.environ` through. So the difference between local and remote runs is environmental.

Raw GitHub job logs need admin rights; the anonymous request returned HTTP 403, and no credential was
used. The failure signatures were therefore confirmed in two ways:

* the public run/job/step API showed which steps failed;
* an exact local reproduction on the unmodified workflow gave the same tests, counts and exception
  text (`evidence/CI_FAILURE_BASELINE.md`).

## 2. The fix (CI configuration only)

One step was added to three jobs: `ci.yml` `guards`, `ci.yml` `backend` and `postgres.yml` `postgis`.
It sits immediately after `actions/setup-python@v5` and before `Install backend dependencies`, so it
runs before any step that imports the backend. The step is byte-identical in all three jobs:

```yaml
      - name: Job-scoped ephemeral SECRET_KEY (test only)
        shell: python
        run: |
          import os
          import sys
          from secrets import token_urlsafe

          if "SECRET_KEY" in os.environ:
              sys.exit("SECRET_KEY is preset; CI uses only a key generated for this job.")
          key = token_urlsafe(48)
          print(f"::add-mask::{key}", flush=True)
          with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8", newline="\n") as github_env:
              github_env.write(f"SECRET_KEY={key}\n")
```

How each requirement is met:

* **Fresh key in every job run.** The key is 48 bytes from the OS CSPRNG, which gives 64 URL-safe
  characters. It is valid under the unmodified validator.
* **Not visible to other jobs.** `GITHUB_ENV` gives the key only to the later steps of the same job,
  so no other job ever sees it.
* **No stored key anywhere.** There is no key in any workflow, `env:` block, GitHub Secret, artifact
  or repository file.
* **No shell quoting.** `shell: python` is a built-in runner shell on Windows and Ubuntu. This
  sidesteps the different quoting rules of `pwsh` and `bash`.
* **The existing guard still holds.** `from secrets import …` keeps the guard that bans the substring
  `secrets.` (the GitHub secrets context) unchanged and green.
* **A preset key is refused.** On a runner that already has `SECRET_KEY`, such as a self-hosted
  runner or this host, the step fails instead of reusing that key.
* **The mask is registered before export.** GitHub prints variables exported through `GITHUB_ENV` in
  the `env:` block of every later step's log header. Without a mask, the key would appear there in
  clear text. `::add-mask::` is the runner's only masking mechanism, and the runner consumes that
  command line rather than logging it. The value is never written to a log.
* **`ops` gets no key.** Its suite passed with no `SECRET_KEY` at all (117/118 passed), because it
  never imports the application. `frontend` has no Python.
* **Contract test (justified CI-only addition).** `ops/tests/test_ci_contract.py::test_backend_jobs_draw_their_own_masked_secret_key`
  pins the contract, following the TASK_230 convention. It checks that every job running backend
  `pytest` has exactly one key step right after setup-python, masked before export. It also checks
  that no literal key exists and that the other jobs have no key step. Without it, nothing would
  stop a later edit from removing the step or putting a static key back. A mutation check confirmed
  it: all 8 mutations behaved as expected.

**What did not change:**

* the application code, `config.py`, `main.py`, every backend test, migrations and models;
* the TASK_253 gate, the TASK_255 persistence code and the release control plane;
* `needs: guards`, the PostGIS service and database `agrosat_h0a_ci`, and the per-file loop;
* Python 3.14 and Node 24, the migration checks, and `npm audit --audit-level=high`;
* nothing uses `continue-on-error`, and no test was skipped or removed.

`git diff 7e20f08 7ee3f29` touches exactly the three files above. Those files are identical between
`3bcbcab` and `7e20f08`, so `7ee3f29` also applies cleanly onto `main` alone.

## 3. Evidence summary

Full tables are in `evidence/TEST_MATRIX.md`.

**Harness.** A clean venv was built with the CI install command. The job's own YAML steps were run
with:

* the host `SECRET_KEY` and every AgroSat, database and provider variable removed;
* the key step executed through a real temporary `GITHUB_ENV` file.

| Lane | Before (`7e20f08`, no key) | After (`7ee3f29`, job key) |
|---|---|---|
| Guards | **1 failed, 136 passed** (`SECRET_KEY is empty`) | **137 passed**; web-startup 6 passed; rollback contract exit 0 |
| Backend (worktree) | Interrupted, 5 collection errors (`SECRET_KEY is empty`) | **1783 passed, 195 skipped, 0 failed**. The skips are 194 × no PostgreSQL URL and 1 × release-manifest (HEAD not on `origin`) |
| Backend (CI-like clone: HEAD on `origin/task/256…`, `origin/main` = `3bcbcab`) | — | **1 failed, 1783 passed, 194 skipped**. The release-manifest test now runs and passes. **The launcher preflight test fails, see §4** |
| Ops | 117 passed (no key needed) | 118 passed (no key, by design); PowerShell parse exit 0 |
| PostgreSQL (disposable PG 16.14 / PostGIS 3.6.2, 127.0.0.1:55456, non-superuser role) | 34/16/8 passed, then `test_task225_closed_loop_postgres` **12 failed, 2 passed**; loop stops | **brand-new empty DB**: 17 revisions to `0016_operational_command_center`, rollback contract exit 0, **16 files, 195 passed, 0 failed, 0 skipped** |
| TASK_255 regression | — | **50 passed** (32 offline + 2 propagation + 16 writer). This includes WRITE_FAILED → child exit 1 → canonical `PARTIAL` → checkpoint `invalid:cycle_not_verified:partial` |
| Security negative controls | — | 13 cases × 3 probes, new processes, nothing patched. Empty, unset, whitespace-only, the `.env.example` placeholder, known defaults, `CHANGEME`, 31 characters, and leading/trailing space or tab are all **rejected**: a bare `import main` exits 1. 32 characters and the CI generator's 64 characters are accepted |
| Key step | — | Identical in 3 jobs; two invocations give different keys; the key passes the validator; a preset key gives exit 1 with nothing exported; a missing `GITHUB_ENV` fails; exactly one stdout line (the mask); the key appears 0 times in any captured test output |
| Static contract | — | YAML 1.2 parse (`on` kept). Only the 3 steps differ, and every other step, service and job env is equal. No literal key, no `secrets.` and no `continue-on-error`. Contract test 5 passed |
| Secret scan | — | `SECRET_SCAN.json` result, see the bundle |

## 4. Remaining blockers (not fixed here, by scope)

1. **The remote Backend job is predicted to fail on one host-bound test.** The test is
   `backend/tests/test_worktree_runtime_config.py::LauncherContractTests::test_preflight_starts_no_services_and_creates_no_marker_or_junction`.
   - It runs `start.bat --preflight`, which requires the checkout to be a git worktree of `C:\AgroSat`.
   - It also requires `C:\AgroSat\backend\.env`, the venv and `node_modules` to exist. These are existence checks only; the `.env` content is never read.
   - It passes here only because the worktree belongs to the production checkout's repository. In a clean clone it fails with `[ERROR] Repository identity could not be verified.`, and a GitHub runner has no `C:\AgroSat`.
   - It is unrelated to `SECRET_KEY`. It was hidden only because the Backend job never ran.
   - It needs its own task, for example making the test or the launcher contract runner-aware. Changing or skipping it here was out of scope.
2. **The frontend `npm audit --audit-level=high` failure** stays red and visible.
   - It was first seen on run `37772232312` (`f345881`, 2026-10-08).
   - It is untouched and needs its own approved task.
3. **First remote execution of jobs that have never run.** `backend`, `ops` and 12 PostgreSQL files
   have never run on a GitHub runner (pwsh 7, en-US, hosted image). Local evidence cannot exclude
   other runner-only differences.
4. **The Linux PostgreSQL lane is INCOMPLETE locally.** This host has no Linux, WSL, Docker or Podman.
   The equivalent run on Windows passed. PostGIS here is 3.6.2; the CI image has 3.4.

## 5. Publication and remote qualification (separately authorized; NOT done)

1. **Authorize the publication.** The operator approves publication and picks one option:
   - (a) push `task/256-ci-test-runtime-security-context` as it is. This also publishes the unreleased TASK_253 (`5a690cb`, `6bf7106`) and TASK_255 (`4e449f1`, `7e20f08`) commits on that branch;
   - (b) cherry-pick `7ee3f29` onto a new branch from `origin/main` `3bcbcab`. It applies cleanly, as section 2 shows.
2. **Push only that branch,** using an exact per-SHA allow rule. Do not merge or tag.
3. **Watch both triggered workflows,** `CI` and `PostgreSQL contracts`, for that head SHA. Record the run and job ids.
4. **Check the logs.** Confirm the following in the job logs:
   - the key step succeeded in `guards`, `backend` and `postgis`;
   - later step headers show `SECRET_KEY: ***`;
   - no 64-character key appears anywhere;
   - `ops` and `frontend` have no `SECRET_KEY`.
5. **Compare the results with the expected outcome:**

   | Job | Expected |
   |---|---|
   | Guards | green (6 + 137 passed) |
   | PostgreSQL | 16 files, 195 passed |
   | Ops | 118 passed |
   | Backend | expected red on exactly the launcher preflight test (blocker 1) |
   | Frontend | red on npm audit (blocker 2) |

   Any other failure is new evidence; investigate it and do not assume it has this cause.
6. **Report the remote status from those run ids only.** CI is green only when every required job
   is green, which needs blockers 1 and 2 resolved in their own tasks.

## 6. Safety record

The following was not done:

* no push, PR, merge, rebase or tag;
* no deploy, release pointer change, Scheduled Task change, service restart, or any write to
  `C:\AgroSat` or `C:\AgroSat_runtime`;
* no production database connection and no read of the production `.env` or `SECRET_KEY`. The
  Machine-scope variable was checked for presence only and removed from every test environment;
* no CDSE or provider traffic and no provider credentials;
* no GitHub write. Only anonymous public GETs were made.

**Production non-mutation.** Read-only before/after snapshots are compared in
`evidence/PRODUCTION_NON_MUTATION.md`.

**Disposable PostgreSQL cluster.** It lived in the session scratchpad, used a non-superuser test role
and was stopped at the end.

**Rollback.** `git revert 7ee3f29` restores the previous, failing workflows. There is no schema,
data or runtime effect, so nothing else needs to be undone.

**Side effects after publication:**

* `backend`, `ops` and the whole PostgreSQL loop start running remotely, which uses more runner
  minutes;
* they may expose further failures (see §4).

The application's runtime behaviour is unchanged.

## 7. Files

* `.github/workflows/ci.yml`: 4 header comment lines and the key step in `guards` and `backend`.
* `.github/workflows/postgres.yml`: 4 header comment lines and the key step in `postgis`.
* `ops/tests/test_ci_contract.py`: `import re` and `test_backend_jobs_draw_their_own_masked_secret_key`.
* `docs/TASK_256_RESULT.md`: this report.
* The operator's specification `TASK_256.md` stays untracked, by repository convention.

TASK_256_LOCAL_COMPLETE — NO GIT PUSH, NO PRODUCTION MUTATION, NO CDSE AUTHENTICATED REQUESTS, REMOTE CI NOT YET QUALIFIED.
