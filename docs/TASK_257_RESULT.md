# TASK_257 — Make the launcher preflight safety tests checkout-topology aware: result

**Status: PASS (LOCAL).** The same real `start.bat --preflight` passes in the verified developer worktree and
is refused on repository identity in an unrelated clean clone, both without side effects. All required
regressions pass, and only the allowed test file plus this report changed. GitHub Actions was not run, because
pushing was not authorized: **`REMOTE_CI_NOT_RUN`**. There is no `CI_GREEN` claim.

| Item | Value |
|---|---|
| Date | 2026-10-13 |
| Branch | `task/257-launcher-preflight-ci-portability`, local only, not pushed |
| Worktree | `C:\AgroSat_worktrees\task_257` |
| Base | `699e7317023c058f17d657aeef009a6b209e5c76` (TASK_256 report). Parent `7ee3f29fb37804bf8e81a905a23dcc64232c9d42` (TASK_256 fix). `origin/main` `3bcbcab3db0386f4013bf54189186e3a4b0f9fc9` is an ancestor |
| Test commit | `d43f7f003c34cb0f277ef5788a3f3100041adfff` (parent `699e731`): `backend/tests/test_worktree_runtime_config.py` only |
| Report commit | this file (parent `d43f7f0`) |
| Evidence | `C:\AgroSat_backups\TASK_257_LAUNCHER_PREFLIGHT_20261013_152330` (sealed by `SHA256SUMS.txt`) |

## 1. Root cause (verified before editing)

The precheck confirmed every assumption of the task (`PRECHECK_AND_BASELINE.md`). HEAD, branch and the clean
working tree matched; `start.bat` and the test matched the description.

* `start.bat --preflight` checks the checkout files first. It then requires the launcher's and the source's Git
  common directories to match, and the hard-coded `C:\AgroSat` common directory to exist and match too:
  - `if not defined PRIMARY_COMMON goto :identity_error`;
  - `if /I "%IDENTITY_MODE%"=="git" if /I not "%PRIMARY_COMMON%"=="%LAUNCHER_COMMON%" goto :identity_error`.
  
  Only after that does it resolve `.env` (local first, then verified-primary, existence only), the venv and
  `node_modules`. Preflight returns with `[PASS]` before any port probe, junction or service start.
* The old test demanded exit 0 and `runtime config mode = verified-primary` **unconditionally**.
* **Negative control on the exact base.** In a clean independent clone of `699e731`, the unchanged test file
  gave 1 failed and 17 passed. The full backend suite gave **1 failed, 1783 passed, 194 skipped**, the same as
  TASK_256. The sole failure is `test_preflight_starts_no_services_and_creates_no_marker_or_junction`
  (`1 != 0 : launcher preflight failed`).
* **The launcher was right.** The real launcher in that clone returned exit 1 with exactly
  `Source checkout root: "<clone>"` and `[ERROR] Repository identity could not be verified.`, because the clone's
  common dir `<clone>\.git` is not `c:\agrosat\.git`. On a runner without `C:\AgroSat` it stops one line
  earlier, with the same message.
* **The test was wrong.** The refusal is the intended fail-closed behaviour; the expectation was the defect.

## 2. The change (test only)

`backend/tests/test_worktree_runtime_config.py`, +238/−18. `start.bat`, the workflows, `config.py` and every
runtime module are byte-identical to the base.

**Topology is fixed before the real launcher runs.**
* `_git_common_dir(root)` runs a bounded, read-only `git -C <root> rev-parse --path-format=absolute
  --git-common-dir` with a 15 s timeout and stdin closed.
* The path is normalised with `os.path.normcase(os.path.abspath(...))`. This is the same rule as the launcher's
  `%~f` expansion compared with `if /I`.
* The result counts only if it is a single line and the directory holds an `objects` store. Otherwise it is
  `None`.
* `_is_trusted_topology(ROOT)` is true only when `ROOT` (which here is also `LAUNCHER_ROOT`) and `C:\AgroSat` have
  the same verified common directory. An unavailable or unrelated root is **untrusted, never skipped**.
* Git discovery variables (`GIT_DIR`, `GIT_COMMON_DIR`, `GIT_WORK_TREE`, …) are removed from the environment of
  both the probe and the launcher. Neither can be redirected away from the other.
* No `.env` content is ever read. The only `.env` access is an existence check, used to predict the truthful
  mode.

**`test_preflight_starts_no_services_and_creates_no_marker_or_junction`** runs the real
`cmd.exe /d /c start.bat --preflight` in both topologies. It uses a 60 s timeout, closed stdin, and its own
hidden console (`CREATE_NO_WINDOW`), so `chcp` and `title` no longer touch the runner's console. It then checks:

| Always | Trusted topology | Untrusted topology |
|---|---|---|
| stderr empty; no `postgres…://`, `secret_key=`, `database_url=` or `password=` in the output (checked first, reported without echoing); no service-start line; footprint unchanged (listings of root/`backend`/`frontend`, launcher marker, `node_modules` reparse state and mtime) | exit **0**. The exact 7-line sequence, with each value checked against the filesystem: source root, `Verified source identity: git`, dependency root `C:\AgroSat`, the truthful `runtime config mode` (`local` only if `backend\.env` exists), the selected Python and frontend source in the launcher's own local-then-primary order, and the exact PASS line. Any nonzero exit fails, including a missing venv, `.env` or `node_modules` | no PASS line; exit exactly **1**; exactly two lines: `Source checkout root: "<root>"` (case-insensitive, `samefile` fallback for short-name spellings) and the exact identity refusal. Any other reason, exit code or output fails |

**New runtime tests.** They run on every host, independent of whether `C:\AgroSat` exists. Each creates a
disposable `TemporaryDirectory` holding a brand-new `git init` repository with only an empty `backend\main.py`
and a `{}` `frontend\package.json`. No commit is made and no Git identity is needed. Each test asserts that the
directory is removed afterwards. The scratch root is never `C:\AgroSat` and never claims to be it.
* `test_preflight_refuses_an_unrelated_checkout`: a byte copy of the real launcher, run inside the unrelated
  repository, must be refused exactly as above.
* `test_preflight_root_refuses_a_source_from_another_repository`: the real launcher with
  `--preflight-root <unrelated>` must be refused. This is the second topology mismatch, launcher versus source.

**New static contracts.** All existing static assertions are kept unchanged.
* `test_identity_refusal_is_the_launchers_fail_closed_exit_before_any_runtime_resolution`:
  - `:identity_error` prints exactly the refusal the runtime test expects and exits 1;
  - both identity gates precede `set "RUNTIME_CONFIG_MODE=local"`.
* `test_preflight_returns_before_any_port_probe_link_or_service_start`: the preflight `[PASS]` + `exit /b 0`
  block precedes `call :require_free_port`, `call :create_frontend_link`, `mklink` and `start "AgroSat`.

## 3. Verified topology semantics

| Topology | Probe result | Real launcher | Test branch | Test |
|---|---|---|---|---|
| Developer worktree `C:\AgroSat_worktrees\task_257` | `c:\agrosat\.git` = `c:\agrosat\.git` → trusted | exit **0**, 7 lines, `verified-primary`, Python/`node_modules` from `C:\AgroSat`, `[PASS]` | `verified-preflight` | pass |
| Clean independent clone of `d43f7f0` (own `.git`, `origin/main` = `3bcbcab`, HEAD on simulated `origin/task/257…`) | `<clone>\.git` ≠ `c:\agrosat\.git` → untrusted | exit **1**, exactly source line + `[ERROR] Repository identity could not be verified.` | `identity-refusal` | pass (ran, not skipped) |
| Fresh unrelated repository + launcher copy (in-module, any host) | own `.git` → untrusted | exit **1**, exact refusal | `identity-refusal` | pass |
| Real launcher `--preflight-root <unrelated repository>` (in-module, any host) | launcher ≠ source | exit **1**, exact refusal | `identity-refusal` | pass |
| Primary root absent: the GitHub-runner case, emulated with control C-A0 | primary has no common dir → untrusted | exit **1**, exact refusal | `identity-refusal` | pass |

The branch actually taken, and the exit and stdout it saw, were recorded by read-only spies around the real
functions (`scripts/t257_observe_test.py`). They were confirmed by an observer that does not import the test
(`scripts/t257_launcher_probe.py`). Both observers found stderr empty, zero sensitive hits and an unchanged
footprint.

## 4. Evidence summary

Full tables are in `TEST_MATRIX.md`.

**Harness.**
* A clean Python 3.14.5 venv built with the CI install command.
* TASK_256's emulator runs the job's own YAML steps:
  - the host's Machine-scope `SECRET_KEY` and all AgroSat, database, provider and token variables are removed;
  - the job's key step draws a fresh job-scoped key through a temporary `GITHUB_ENV`;
  - captured output contains the key 0 times.
* No database and no provider.

| Lane | Command | Trusted worktree | Clean clone |
|---|---|---|---|
| Baseline, unchanged test, base `699e731` | `python -m pytest tests -q -p no:cacheprovider` | — | **1 failed, 1783 passed, 194 skipped** (sole failure: the preflight test) |
| Relevant test file | `python -m pytest tests/test_worktree_runtime_config.py -v -rA -p no:cacheprovider` | **22 passed, 0 skipped** | **22 passed, 0 skipped** |
| Backend suite (unchanged CI step) | `python -m pytest tests -q -p no:cacheprovider` | **1787 passed, 195 skipped, 0 failed** | **1788 passed, 194 skipped, 0 failed** |
| Skip inventory (`-rs`) | same + `-rs` | 194 × `AGROSAT_TEST_DATABASE_URL is not set` + 1 × release-manifest (HEAD not on `origin/*`) | 194 × `AGROSAT_TEST_DATABASE_URL is not set` only; the release-manifest ancestry test **ran and passed** |
| Ops | PowerShell `ParseFile` over `ops/**/*.ps1`; `python -m pytest ops/tests -q -p no:cacheprovider` | exit 0; **118 passed** | — |
| Guards | rollback-contract; web-startup; retired-endpoint suites | exit 0; 6 passed; **137 passed** | — |

* **Workflow identity.** The `ci.yml` blob `75353171…` and the `postgres.yml` blob `b4f7f26c…` are identical at
  base and HEAD. `git diff --quiet 699e731 HEAD -- .github start.bat backend/config.py ops frontend` exits 0.
* **Security negative checks.** `scripts/t257_mutation_harness.py` runs the unchanged test method against
  disposable launcher copies, each altered by an exact text substitution. Trusted sandboxes inside the worktree
  share `C:\AgroSat\.git`; untrusted sandboxes are fresh repositories. The real `start.bat` was never written;
  its SHA-256 `39647f66…` is the same before and after.
  - **3/3 controls pass:** unmodified, trusted; unmodified, untrusted; primary absent.
  - **19/19 mutations are rejected:**
    - forced refusal or a missing Python in the trusted topology;
    - an untruthful mode line;
    - PASS with exit 3, or exit 0 without PASS;
    - a service-start line;
    - a marker, a junction or another artifact;
    - stderr output, or a configuration line;
    - identity gates removed (an apparent success in an untrusted topology);
    - a wrong refusal text, exit 2 or exit 0;
    - a different refusal reason.
  - Every sandbox was removed, and the worktree `git status` was identical before and after.
* **Scratch cleanup.** No `agrosat-preflight-*` directory remains in `%TEMP%`.
* **Secret scan.** `SECRET_SCAN.json` covers every evidence file and both committed files. Values are never
  echoed.

## 5. Known limitations

1. **Remote CI is unqualified.**
   - GitHub Actions has not run this branch. Hosted-runner differences (pwsh 7 for other steps, image git
     configuration, temp-path spelling) cannot be excluded locally.
   - The `windows-latest` Backend job also needs TASK_256's key step, because it is not on `origin/main`.
   - The independent **frontend `npm audit --audit-level=high`** failure stays red. It is outside this task.
2. **Archive-manifest topology.** Suppose a non-Git copy of the repository carried a `release-manifest.json`
   that the launcher's legacy archive rule accepts. The test classifies it as untrusted, but the launcher could
   accept it, so the test would **fail loudly** rather than pass silently. Archive exports do not run the
   backend suite, so this case was not exercised.
3. **Aliased spellings of the same store.** A junction, `subst` or 8.3 spelling can name the same store
   differently. The launcher and the test both compare the normalised path text, so both treat such a checkout
   as untrusted: the launcher refuses, and the test expects that refusal. This is consistent, and it is the
   launcher's pre-existing behaviour.
4. **No process or port enumeration.** "No service started" is proven three ways:
   - the output;
   - the static ordering contract;
   - the unchanged footprint.

   Processes and ports are not enumerated, because production services on this host use the same ports and a
   diff would be racy. The footprint covers the launcher's write targets (root, `backend` and `frontend`
   listings, marker, `node_modules`), not a recursive hash of the tree.
5. **The trusted branch depends on production files.** On this host it needs `C:\AgroSat` to keep its venv,
   `node_modules`, `backend\.env` and an `npm.cmd` on PATH (existence only). If any is missing, the test fails
   by design: that is a genuine failed local preflight.
6. **Windows only.** The test is Windows-only (`cmd.exe`), as before. The Ubuntu PostgreSQL job collects only
   `tests/*postgres*.py`.

## 6. Publication (separately authorized; NOT done)

* **Option (a): push this branch.** This also publishes the unreleased TASK_255 commits (`4e449f1`, `7e20f08`)
  and TASK_256 commits (`7ee3f29`, `699e731`).
* **Option (b): cherry-pick.** Cherry-pick `d43f7f0` together with TASK_256's `7ee3f29`. The test file,
  `start.bat` and `config.py` are identical between `origin/main` `3bcbcab` and the base, so `d43f7f0` applies
  without conflict.
* **After publication**, read the Backend job's result from its own run id. The expected result is a pass on the
  launcher test through the `identity-refusal` branch.
* **CI is green only** when every required job is green, which still needs the npm audit task.

## 7. Safety record

**Not done:**
* no push, PR, merge, rebase, tag or GitHub write;
* no CI dispatch;
* no deploy, release pointer change, Scheduled Task change or service restart;
* no write to `C:\AgroSat` or `C:\AgroSat_runtime`;
* no production database connection;
* no read of any `.env`, of the Machine-scope `SECRET_KEY` value or of any provider credential;
* no CDSE, Statistical, Process or Catalog request, and no collection.

**Production non-mutation.** Read-only before/after snapshots are compared in `PRODUCTION_NON_MUTATION.md`.
They cover:
* `C:\AgroSat` HEAD and refs, tracked status, `start.bat` hash, the `backend\.env` stat (never opened), and the
  `frontend` entries and marker;
* the runtime pointer `R20261009-task252` / `3bcbcab`;
* the `control` and `scheduler` files;
* the 14 `*AgroSat*` Scheduled Tasks, with the configuration XML hash kept apart from the trigger timestamps;
* the PostgreSQL service.

The only differences are:
* scheduler timestamps advanced by the tasks' own triggers;
* this worktree's own HEAD in `git worktree list`, which moved because of the authorized local commits.

**Rollback.** `git revert d43f7f0` restores the old, host-bound expectation. There is no schema, data or runtime
effect, so nothing else needs to be undone.

**Side effects.** Each run of the test file now:
* starts `cmd.exe` 3 times;
* runs `git` 10 times from the test itself, each with a 15 s timeout (the launcher's own `git` calls are bounded
  by its 60 s timeout);
* creates and removes 2 temporary repositories, in about 1 s.

The application's runtime behaviour is unchanged.

## 8. Files

* `backend/tests/test_worktree_runtime_config.py`: topology-aware preflight contract, 2 runtime scratch tests,
  2 static contracts.
* `docs/TASK_257_RESULT.md`: this report.
* The operator's specification `TASK_257.md` stays untracked, by repository convention.

TASK_257_LOCAL_PASS — NO GIT PUSH, NO PRODUCTION MUTATION, NO CDSE AUTHENTICATED REQUESTS, REMOTE CI NOT YET QUALIFIED.
