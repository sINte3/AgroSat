# TASK_255 — Satellite index persistence correctness and fail-closed collector propagation

**TASK_255_RESULT: PASS** (development and isolated tests only; nothing pushed, merged or deployed)

A failed `satellite_index_records` write was reported as an existing-record skip. Through the
unchanged orchestration contracts that became a successful field, a successful multi-index batch, a
`SUCCESS` canonical cycle and a **verified** TASK_253 acquisition checkpoint, after which the gate
skipped the next collection. A negative control on the base code reproduces that whole chain.
The writer now has a typed outcome. A failed write is an error of the field and of the child process.
End-to-end tests on real PostgreSQL show the failure reaching every layer, and successful inserts and
genuine existing rows stay correctly classified.

## 1. Identity

| | |
|---|---|
| Worktree / branch | `C:\AgroSat_worktrees\task_255`, `task/255-satellite-index-persistence-correctness` (local only, not pushed) |
| Base (approved) | `6bf7106556daaa2836d41dbf5d253654efff5ef0` (TASK_253 report; code `5a690cb`), verified at entry |
| Production / origin/main | `3bcbcab3db0386f4013bf54189186e3a4b0f9fc9` (R20261009-task252), unchanged |
| Code commit | `4e449f1` fix(task255): a failed satellite-index write is never an existing-record skip |
| Report commit | this file (the commit after `4e449f1`) |
| Alembic head | `0016_operational_command_center`, unchanged: no migration |
| Evidence | `C:\AgroSat_backups\TASK_255_PERSISTENCE_CORRECTNESS_20261012_163846` |
| Untracked | `TASK_255.md` (the operator's task specification; specifications are not tracked) |

**Entry state** (`audit/ENTRY_IDENTITY.txt`):
- HEAD = base, and `git status --porcelain` showed only `?? TASK_255.md`.
- The worktree is a distinct linked worktree (`.git/worktrees/task_255`).
- HEAD is 2 commits ahead of origin/main (the TASK_253 commits) and 0 behind.
- `C:\AgroSat` (main, `97f1653`) and `task/253-…` (`6bf7106`) were not touched.

### Files changed (`git diff --stat 6bf7106 4e449f1`)

| File | Change | Why |
|---|---|---|
| `backend/scripts/collect_satellite_indices.py` | +235/−74 | the fix (writer contract and `run_real` accounting) |
| `backend/tests/test_task255_persistence_outcome.py` | new, 32 tests | offline contract and accounting |
| `backend/tests/test_task255_persistence_postgres.py` | new, 16 tests | writer outcomes on real PostgreSQL |
| `backend/tests/test_task255_failure_propagation_postgres.py` | new, 2 tests | child → runner → canonical → checkpoint |
| `backend/tests/task255_support.py` | new | fixture service and real PostgreSQL fault injection |
| `backend/tests/task255_child_launcher.py` | new | runs the unmodified child process against the isolated DB |
| `backend/tests/test_satellite_write_safety.py` | +4/−3 | asserted `True` = inserted; now asserts `INSERTED` |
| `backend/tests/test_task253_acquisition_gate_postgres.py` | +7/−5 | read `False` as "skip"; now compares the typed outcome |

Nothing else changed:
- `run_multi_index_collection_cycle.py`, `collect_satellite.py`, `acquisition_gate.py` and `provider_governor.py` are untouched;
- no schema, migration, frontend, CI, ops, scheduler or `.env` change;
- `run_ndvi_collection_cycle.py` and the index math are untouched.

## 2. Root cause

Full trace with base line numbers: evidence `audit/ROOT_CAUSE_AND_TRACE.md`.

- `_insert_satellite_index_record()` (base L659-727) returned `False` in two cases:
  - when `check_exists_by_key()` found the key (L683-685);
  - when **any** exception hit the INSERT or the COMMIT (L722-725: rollback plus `logger.exception`).
- `run_real()` (base L1148-1153) counted every `False` as `db_skipped`, and never as an error. The field therefore stayed `status: ok`. The JSON reported `errors 0`, `failure_count 0` and `exit_code 0`, and the process exited 0.
- **Overwrite was not atomic.** `--overwrite` (base L1115-1131) committed the `DELETE` in its own transaction before the replacement INSERT. A failed DELETE was swallowed silently.
- **Unsanitized log.** `logger.exception` wrote raw driver text, the SQL and the bind values to stderr, which the runner persists.
- **Wrong JSON exit code.** The JSON `exit_code` was hard-coded to 0 even when the process exited 1, for example after a provider error.
- **Tests that relied on the bool:**
  - `test_satellite_write_safety::test_insert_real_reaches_mocked_boundary` (`True` = inserted);
  - the TASK_253 PostgreSQL test's child (`False` = skip).

  No test asserted failure-as-skip explicitly.

**Uniqueness of `(field_id, captured_date, index_code)`**
- **Model and migration.** The model (`models/monitoring.py:116-118`) and migration `0002` define the unique constraint `uq_satellite_index_records_field_date_code`, and no migration drops it.
- **Isolated database at head.** It has that non-deferrable unique key, no CHECK constraint and no trigger (`tests/isolated_db_satellite_index_records_metadata.json`).
- **Production.** This task did not access production. The TASK_248 read-only preflight of 2026-10-08 lists the same unique key in production (`TASK_248_…\preflight\fk_reference_analysis.json`). Production's PK and FK names differ from the migration's, so the fix depends on no constraint name.

**Concurrency.**
- The collector serialises its own children through mutexes.
- Manual writers and operators are not serialised.
- The database key makes a duplicate impossible. The only defect was classification.

## 3. The typed outcome contract

`collect_satellite_indices.py`:

| Outcome | Meaning | How it is established |
|---|---|---|
| `PersistenceOutcome.INSERTED` | this call's transaction committed | `INSERT … RETURNING id` returned an id and `COMMIT` returned |
| `PersistenceOutcome.ALREADY_EXISTS` | a row with the exact key is present | the read-only pre-check found it, or `ON CONFLICT (field_id, captured_date, index_code) DO NOTHING` returned no id **and** a re-read of the exact key found the row |
| `WRITE_FAILED` = `SatelliteIndexWriteError` | not provably persisted | every other path: pre-check failure (`exists_check`), DELETE (`replace_delete`), INSERT (`insert`), conflict without a readable row (`conflict_check`), COMMIT (`commit`, with `commit_outcome_unknown`) |

How the contract behaves:
- **No bool.** `PersistenceOutcome` members raise `TypeError` on truth testing, so a caller written for the old bool fails loudly instead of misreading the result.
- **What a failure carries.** `SatelliteIndexWriteError` carries the field, date, index, stage, exception class and SQLSTATE. It never carries the driver message, SQL, bind values or connection target. It is raised `from None`.
- **Conflict handling.** `ON CONFLICT` on exactly the key columns follows the NDVI writer's existing convention (`collect_ndvi.persist`). Its arbiter is only the unique index on those columns. A raised `23505` (for example on the primary key), a foreign-key, NOT NULL, permission, read-only or connection error is never `ALREADY_EXISTS`.
- **Transactions.** Rollback runs on every failure.
- **Cache.** Invalidation runs only after a successful commit and outside the failure path. A cache outage logs the existing warning and keeps `INSERTED`.
- **Session close.** A close failure after commit also keeps `INSERTED`.
- **`--overwrite`.** The DELETE and the INSERT run in one transaction with one COMMIT, so a failed replacement keeps the original row. The canonical cycle never passes `--overwrite`. A row referenced by an `ON DELETE RESTRICT` foreign key now fails visibly (`replace_delete`, `23503`) instead of silently.
- **Provenance and quality gates.** `require_real_provenance`, the enterprise guard, `validate_index_quality` and `field_sample_gate` are unchanged and still run first.

### Child summary semantics

The JSON keeps every existing key. What is new or changed:
- **Failure counters.**
  - `errors` counts provider errors **plus** failed writes.
  - `db_write_failed` (new) counts failed writes only.
  - `db_skipped` / `db_skipped_existing` count only confirmed existing keys.
- **Field counts.** `failure_count` / `success_count` now count fields: failed means at least one collection or persistence error. Before, they were `errors` and `fields − errors`, which could go negative. For the one-field invocations the runner makes, the old value is unchanged whenever there was at most one error.
- **Exit code.** `exit_code` is the code the process really exits with: 1 when `errors > 0`. Before, it was a constant 0.
- **`per_field_results` (new).**
  - It holds the status: `ok`, `write_failed`, `collection_error`, `all_skipped` or `skipped_no_geometry`.
  - It also holds the sanitized `errors`, the counters and `write_failures` (stage, error type, SQLSTATE).
- **Unchanged outcomes.** Quality-blocked, multi-day-ambiguous and no-scene outcomes keep their own counters and exit 0. A provider failure stays `collection_error` and exits 1.
- **Remaining candidates.** The writer continues with the remaining candidates of the field, since each write is its own transaction. Every failed key is listed.

## 4. Failure propagation proof (real PostgreSQL)

**How each layer runs in the tests**
- **Child.** Each collector child is a real `collect_satellite_indices.py` process. It is started by the runner's own `execute_child` through `tests/task255_child_launcher.py`, which provides:
  - the isolated DB;
  - Python sockets limited to loopback;
  - the injected fixture service (`FixtureMultiIndexService`, the real service class with its provider calls replaced, so `require_real_service` runs unchanged);
  - a test-only mutex.
- **Runner and canonical collector.** Both are the real modules, called with the commands they build themselves.
- **Gate.** The gate is real except for its Catalog (`task253_support.Catalog`).
- **The failure.** PostgreSQL itself rejects field A's NDMI INSERT: the transaction is switched to READ ONLY, giving SQLSTATE `25006`.

| Layer | Fixed code (`test_task255_failure_propagation_postgres.py`) | Base code (negative control) |
|---|---|---|
| child | exit 1; JSON `exit_code 1, errors 1, failure_count 1, db_write_failed 1, db_skipped 0`; field `write_failed`, `write_failures=[ndmi, insert, 25006]` | exit 0; `exit_code 0, errors 0, failure_count 0, db_skipped 1` |
| multi-index runner | exit 1; `failed_field_ids [A]`, `successful [B]`, `retry_queue_after [A]`, 2 attempts for A; `cycle_summary.json` exit 1; state retry queue `[A]` | exit 0; `successful [A, B]`, `retry_queue_after []`, 1 attempt |
| canonical cycle | exit 1, `run_status PARTIAL`; `stages.multi.unfinished_field_ids [A]`; DB run `degraded/degraded/operational` | exit 0, `SUCCESS`; DB run `succeeded/healthy` |
| TASK_253 checkpoint | `invalid`, reason `cycle_not_verified:partial` | `verified` |
| next cycle | same day, DB healthy: gate `COLLECTION_REQUIRED` (reason `checkpoint_invalid`), 2 children, NDMI inserted, `SUCCESS`, checkpoint `verified` | next day: gate `NO_NEW_ACQUISITIONS`, 0 children, NDMI row still missing |
| positive control | next day after the verified cycle: `NO_NEW_ACQUISITIONS`, 0 children | — |

**Retry.** After the batch failure, the runner retries A first with the database healthy. It inserts exactly the one missing key, exits 0 and empties the retry queue. No duplicate is created.

**Evidence.** Sanitized JSON artifacts of the fixed runs are in `tests/fixed_json_examples/`; the forbidden-pattern scan found 0 hits. The negative control is in `tests/negative_control_base_6bf7106.json`. It used the base file (blob `00d259a0`) through an evidence-only launcher with identical isolation and fault injection.

No change to `run_multi_index_collection_cycle.py`, `collect_satellite.py` or `acquisition_gate.py` was needed. Their existing contracts propagate a correctly reported child failure:
- runner exit code from the process;
- `verify_batch` / `stage_report`;
- `run_status` never `SUCCESS` with unfinished work;
- `GateRun.finalize` verifying only `final_code 0` + `SUCCESS`.

## 5. Tests

### Isolated database

- **Cluster.** This task created a separate, disposable PostgreSQL 16.14 cluster with `initdb` in the session scratchpad:
  - `127.0.0.1:55432`, superuser `task255_owner`;
  - a throwaway password that was never printed;
  - `lc_messages=C`;
  - `system_identifier 7695744482500536576`.
- **Database.** `agrosat_h0a_task255` with PostGIS, migrated with `alembic upgrade head` to `0016_operational_command_center`. Identity: `tests/isolated_db_satellite_index_records_metadata.json`.
- **Not production.** It is not the production PostgreSQL service (port 5432, PID 4592), and it shares no credentials, data directory or endpoint with it. No production `.env` or connection setting was read.
- **Guards before any write.**
  - `Task225Base` refuses any database not named `agrosat_h0a*`.
  - The new suites check `current_database()`.
  - The child launcher refuses a non-isolated name or an unexpected port, and records each child's `current_database()`/port.

### Results

| Lane | Command (cwd `backend`) | Result |
|---|---|---|
| New offline contract | `python -m pytest tests/test_task255_persistence_outcome.py` | 32 passed |
| New PostgreSQL writer | `t255_testdb.py run python -m pytest tests/test_task255_persistence_postgres.py` | 16 passed |
| New PostgreSQL end-to-end | `… tests/test_task255_failure_propagation_postgres.py` | 2 passed (5 real child processes in the canonical test, 5 in the batch test) |
| Full backend suite, no DB env (= CI "Backend suite") | `PYTHONUTF8=1 python -m pytest -q -p no:cacheprovider tests` | **1784 passed, 194 skipped, 0 failed**; all 194 skips are "AGROSAT_TEST_DATABASE_URL is not set" |
| Full PostgreSQL lane, one process per file (as `postgres.yml`) | 16 `tests/*postgres*.py` files | **195 passed, 0 failed, 0 skipped**, every file exit 0 |
| Final regression on committed `4e449f1` | unit lane + TASK_255/253/251 PostgreSQL files | 1783 passed / 195 skipped / 0 failed; 22 PostgreSQL passed (§5.1) |

Outputs:
- `tests/full_backend_unit_lane.txt`
- `tests/postgres_lane_per_file.txt`
- `tests/final_regression_on_4e449f1.txt`

The scenario-by-scenario matrix is in `tests/TEST_MATRIX.md`.

### 5.1 Final regression on the committed code

Run on HEAD `4e449f1` with a clean tree (`?? TASK_255.md` only), 2026-10-12 17:00–17:02 +05.

| Suite | Result |
|---|---|
| Full backend unit lane | 1783 passed, 195 skipped, 0 failed |
| `test_task255_persistence_postgres.py` | 16 passed |
| `test_task255_failure_propagation_postgres.py` | 2 passed |
| `test_task253_acquisition_gate_postgres.py` | 2 passed |
| `test_task251_collector_idempotency_postgres.py` | 2 passed |

One skip more than the earlier run, which was on the uncommitted tree over `6bf7106`: `test_task218_release_manifest` runs only when HEAD is contained in an `origin/*` ref. `6bf7106` is published as `origin/task/253-…`; the local `4e449f1` is not. So it now skips with "qualified once this commit is published beyond origin/main". That is an environment condition, not a regression, and it re-qualifies after a push.

Skip list: `tests/final_unit_lane_skips_on_4e449f1.txt`.

### Regression coverage

- **Dry-run, apply and existing paths.** Dry-run makes no write and no provider call. Apply makes no write. Skip-existing is covered.
- **Failure and quality paths.** Provider failure, quality-blocked and genuine no-scene runs are covered.
- **Sanitized JSON.** The offline write-failure tests check that no SQL text, bind value, password or URL reaches the error, the log or the child JSON. The evidence capture rescanned every kept artifact.
- **NDVI.** The NDVI runner (`test_ndvi_collection_cycle.py`, `test_collect_ndvi.py`) and the TASK_251 NDVI idempotency PostgreSQL suite are covered.
- **Earlier work.** The TASK_251/251A collector and the TASK_253 gate (90 unit tests + 2 PostgreSQL tests) are covered.
- **Excluded.** The ops suite (`ops/tests`) was not run: no ops file changed.

### CI baseline caveat

The branch was not pushed, so no GitHub Actions run exists for it. Per the TASK_254 read-only snapshot, the two baselines fail at the same steps:
- `main` @ `3bcbcab`;
- `task/253` @ `6bf7106`.

The failing steps:
- CI: `Guards` step 7 and `Frontend` npm audit. The backend and ops jobs are skipped because of the Guards failure.
- `PostgreSQL contracts`: step 8.

These are inherited **release blockers** and need their own task. This task did not touch CI or any guard. The new PostgreSQL suites are portable to that Linux lane:
- The Win32 collector mutex is replaced off Windows by a lock-path-only test lock.
- No Windows-only API is required.

That is not proof that the lane passes in CI.

## 6. Production safety

`audit/PRODUCTION_NON_MUTATION.md`:

| Check | Result |
|---|---|
| Production database `agrosat` | **not accessed**: no read, no write, no DDL/DML |
| Provider | **0 CDSE/Sentinel Hub requests** of any kind |
| Services, Scheduled Tasks, runtime pointer, `.env`, registry, firewall | unchanged |
| Git | no push, merge or remote branch |

What was created: one disposable PostgreSQL process and cluster under the session scratchpad (stopped at the end) and the evidence directory.

## 7. Residual risks and observations

1. **Uniqueness in production is evidenced, not re-verified.** It rests on the TASK_248 read-only preflight of 2026-10-08, which this task must not repeat. If the key were ever absent, `ON CONFLICT (field_id, captured_date, index_code)` would fail with `42P10` on every write. That is loud, fail-closed, `WRITE_FAILED` on every field — never a silent loss or a duplicate. No migration is needed or proposed.
2. **Ambiguous COMMIT.** A COMMIT that raised is reported as `WRITE_FAILED` with `commit_outcome=unknown`, even if the server applied it. The field fails and is retried, and the retry reads the key (`ALREADY_EXISTS`). This is fail-closed by design and was tested.
3. **Non-cooperating concurrent writers.** The database key prevents duplicates. When another writer commits the key first, its row is kept and this run reports `ALREADY_EXISTS`, the same semantics as before. That is proven by a pre-check race and by blocked-writer commit and rollback tests.
4. **Misleading per-attempt diagnostic label (pre-existing, not changed).** The runner's text heuristic `child_failure_category` labels a failed write attempt `cloud`, because candidate lines print `cloud_pct=`. Effects:
   - The label is used only for terminal-stop decisions, and `cloud` is not terminal.
   - The batch, canonical and checkpoint outcomes are correct.
   - The same heuristic would label any failed child of field id 401/403/429 as `authentication`/`rate_limited` (the `" 401"` marker). That still fails closed, but it stops the stage.
   - A structured category (for example from `db_write_failed`) belongs in a separate task.
5. **Other crash paths.** A database outage outside the writer (field query, planning counts, the informational end-of-run counts) still crashes the child before its JSON is written. Exit 1 means the runner records `FATAL_LOG_CONTRACT_ERROR`, so the batch becomes `FAILED`. That is fail-closed and pre-existing. The traceback in stderr is only partly sanitized by the runner.
6. **Manual writers.** `write_multi_index_single_field.py` / `write_multi_index_batch.py` re-raise or count database errors, so they do not have this defect. The batch script prints the raw exception text. That is out of scope.
7. **Release scope.** The fix sits on the TASK_253 branch (gate code included, off by default). Releasing it means releasing that code too, or porting `4e449f1` onto `main`. That is a decision for a release task.

## 8. Deployment status

**Not deployed.** Production stays on `3bcbcab` (R20261009-task252), which does not contain the TASK_253 gate.

**Gate status.** TASK_253 stays disabled; nothing passes `--acquisition-gate`. `footprint` stays blocked; nothing here touches the gate or its policy.

**Next.** No push, merge, release, CI repair, Catalog request or TASK_256 work was started. The next step is the operator's independent review.

## 9. Machine-readable conclusion

```text
TASK_255_RESULT=PASS
PRODUCTION_MUTATIONS=0
CDSE_AUTHENTICATED_REQUESTS=0
FALSE_SUCCESS_ON_DB_FAILURE=NO
CANONICAL_CYCLE_SUCCESS_ON_DB_FAILURE=NO
GATE_CHECKPOINT_VERIFIED_ON_DB_FAILURE=NO
ISOLATED_POSTGRES_TESTS=PASS
DEPLOYED=NO
```
