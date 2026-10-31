"""TASK_268 (AGR-01): independent agronomist approval, against PostgreSQL.

Only an active agronomist of the plan's enterprise who did not create the plan
may approve it. Denial comes before the idempotency replay and the version
check, so a denied actor neither reads a stored success nor records a conflict.

Runs on the TASK_225 harness: the real application and services over synthetic
rows in an isolated ``agrosat_h0a*`` database.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import threading
from types import SimpleNamespace
from unittest import mock

from test_task225_closed_loop_postgres import ClosedLoopFlow


REASON = "Scope, deadline and assignment reviewed"
GUARDED_TABLES = ("agronomy_plans", "agronomy_work_items", "agronomy_events")
ROLE_DENIED = "Only an agronomist can approve a plan"
CREATOR_DENIED = "The plan creator cannot approve their own plan"
INACTIVE_DENIED = "Only an active agronomist of this enterprise can approve a plan"


class ApprovalFlow(ClosedLoopFlow):
    """A confirmed manual case, one draft per test and explicit approvers."""

    def setUp(self):
        super().setUp()
        self.agronomist_a2 = self._user(self.enterprise_a, "agronomist", "t268-agronomist-a2")
        self.agronomist_a3 = self._user(self.enterprise_a, "agronomist", "t268-agronomist-a3")
        self._keys = 0

    def key(self, prefix):
        self._keys += 1
        return f"t268-{prefix}-{self._keys:04d}"

    def confirmed_inspection(self):
        self.seed_quiet_history(self.field_a)
        response = self.client(self.manager_a).post("/api/anomaly-inspections", json={
            "field_id": self.field_a, "source_kind": "manual",
            "reason": "Agronomist reported uneven emergence", "priority": "normal",
            "due_at": (datetime.now(timezone.utc) + timedelta(days=2)).isoformat(),
        }, headers={"Idempotency-Key": self.key("case")})
        self.assertEqual(response.status_code, 201, response.text)
        inspection_id = response.json()["inspection"]["id"]
        self.inspect_and_confirm(inspection_id)
        return inspection_id

    def add_work(self, plan_id, user, *, assigned=True, key=None):
        response = self.client(user).post(f"/api/agronomy-plans/{plan_id}/work", json={
            "expected_version": self.plan(plan_id)["version"], "reason": "Irrigation repair assigned",
            "category": "irrigation", "instruction": "Repair the eastern line and irrigate the block.",
            "assigned_to_id": self.agronomist_a.id if assigned else None,
            "due_at": (datetime.now(timezone.utc) + timedelta(days=3)).isoformat() if assigned else None,
        }, headers={"Idempotency-Key": key or self.key("work")})
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

    def drafted_plan(self, creator, *, work=True, work_key=None):
        response = self.client(creator).post("/api/agronomy-plans", json={
            "inspection_id": self.confirmed_inspection(), "reason": "Plan for the confirmed finding",
        }, headers={"Idempotency-Key": self.key("draft")})
        self.assertEqual(response.status_code, 201, response.text)
        plan_id = response.json()["plan_id"]
        if work:
            self.work = self.add_work(plan_id, creator, key=work_key)
        return plan_id

    def approve(self, plan_id, user, *, key=None, expected_version=None):
        version = self.plan(plan_id)["version"] if expected_version is None else expected_version
        return self.client(user).post(f"/api/agronomy-plans/{plan_id}/transition", json={
            "expected_version": version, "reason": REASON, "operation": "approve",
        }, headers={"Idempotency-Key": key or self.key("approve")})

    def execute_work(self, plan_id, item):
        worker = self.client(self.agronomist_a)
        started = worker.post(f"/api/agronomy-plans/{plan_id}/work/{item['item_id']}/transition", json={
            "expected_version": item["item_version"], "expected_plan_version": self.plan(plan_id)["version"],
            "reason": "Crew on site", "operation": "start",
        }, headers={"Idempotency-Key": self.key("start")})
        self.assertEqual(started.status_code, 200, started.text)
        completed = worker.post(f"/api/agronomy-plans/{plan_id}/work/{item['item_id']}/transition", json={
            "expected_version": started.json()["item_version"], "expected_plan_version": started.json()["version"],
            "reason": "Repair finished", "operation": "complete",
            "result_note": "Line repaired, 40 mm applied, soil moisture restored.",
        }, headers={"Idempotency-Key": self.key("complete")})
        self.assertEqual(completed.status_code, 200, completed.text)

    def guarded(self):
        return self.dumps(self.snapshot(*GUARDED_TABLES))

    def assert_refused(self, plan_id, user, status=403, detail=ROLE_DENIED, **options):
        """The refusal is exact and leaves plans, work and events byte-identical."""
        frozen = self.guarded()
        response = self.approve(plan_id, user, **options)
        self.assertEqual(response.status_code, status, response.text)
        if detail is not None:
            self.assertEqual(response.json()["detail"], detail)
        self.assertEqual(self.guarded(), frozen)
        return response


class DeniedActorTests(ApprovalFlow):

    def test_manager_cannot_approve_the_draft_they_created(self):
        plan_id = self.drafted_plan(self.manager_a)
        before = self.plan(plan_id)
        self.assert_refused(plan_id, self.manager_a)
        plan = self.plan(plan_id)
        self.assertEqual((plan["status"], plan["version"], plan["approved_by_id"], plan["approved_at"]),
                         ("draft", before["version"], None, None))
        self.assertEqual(self.plan_events(plan_id), ["recommendation_created", "work_created"])

    def test_agronomist_cannot_approve_their_own_plan(self):
        plan_id = self.drafted_plan(self.agronomist_a2)
        self.assert_refused(plan_id, self.agronomist_a2, detail=CREATOR_DENIED)
        self.assertEqual(self.plan(plan_id)["status"], "draft")

    def test_manager_and_admin_roles_alone_never_authorize_approval(self):
        plan_id = self.drafted_plan(self.agronomist_a2)
        self.assert_refused(plan_id, self.manager_a)
        self.assert_refused(plan_id, self.admin)

    def test_viewer_of_the_enterprise_is_refused(self):
        plan_id = self.drafted_plan(self.manager_a)
        self.assert_refused(plan_id, self.viewer_a, detail="Viewer is read-only")

    def test_other_tenant_gets_the_indistinguishable_not_found(self):
        plan_id = self.drafted_plan(self.manager_a)
        missing = self.approve(10 ** 9, self.agronomist_b, expected_version=1)
        self.assertEqual(missing.status_code, 404, missing.text)
        for outsider in (self.agronomist_b, self.manager_b):
            response = self.assert_refused(plan_id, outsider, status=404, detail=None)
            self.assertEqual(response.json(), missing.json())

    def test_deactivated_agronomist_is_refused_by_the_service(self):
        """The route dependency is overridden here: the refusal is the service's own."""
        plan_id = self.drafted_plan(self.manager_a)
        self.sql("UPDATE users SET is_active=false WHERE id=:id", {"id": self.agronomist_a2.id})
        self.assert_refused(plan_id, self.agronomist_a2, detail=INACTIVE_DENIED)

    def test_identity_is_rechecked_against_the_stored_role(self):
        plan_id = self.drafted_plan(self.manager_a)
        self.sql("UPDATE users SET role='viewer' WHERE id=:id", {"id": self.agronomist_a2.id})
        self.assert_refused(plan_id, self.agronomist_a2, detail=INACTIVE_DENIED)

    def test_service_refuses_without_any_route_wrapper(self):
        from fastapi import HTTPException
        from schemas.closed_loop_agronomy import PlanCommand
        from services import closed_loop_agronomy

        plan_id = self.drafted_plan(self.manager_a)
        frozen = self.guarded()
        payload = PlanCommand(expected_version=self.plan(plan_id)["version"], reason=REASON, operation="approve")
        with self.assertRaises(HTTPException) as refused:
            closed_loop_agronomy.transition(self.session(), self.manager_a, plan_id, payload, self.key("direct"))
        self.assertEqual(refused.exception.status_code, 403)
        self.assertEqual(self.guarded(), frozen)

    def test_stale_version_from_a_denied_actor_leaves_no_conflict_event(self):
        plan_id = self.drafted_plan(self.manager_a)
        stale = self.plan(plan_id)["version"] - 1
        self.assert_refused(plan_id, self.manager_a, expected_version=stale)
        self.assert_refused(plan_id, self.admin, expected_version=stale)
        self.assertNotIn("conflict", self.plan_events(plan_id))

    def test_stale_version_from_the_creator_leaves_no_conflict_event(self):
        plan_id = self.drafted_plan(self.agronomist_a2)
        stale = self.plan(plan_id)["version"] - 1
        self.assert_refused(plan_id, self.agronomist_a2, detail=CREATOR_DENIED, expected_version=stale)
        self.assertNotIn("conflict", self.plan_events(plan_id))

    def test_denied_actor_reusing_a_command_key_is_refused_not_key_conflicted(self):
        plan_id = self.drafted_plan(self.manager_a, work_key="t268-reused-command")
        self.assert_refused(plan_id, self.manager_a, key="t268-reused-command")

    def test_denial_outranks_state_and_work_validation(self):
        plan_id = self.drafted_plan(self.manager_a, work=False)
        self.assert_refused(plan_id, self.manager_a)


class IndependentApprovalTests(ApprovalFlow):

    def test_second_agronomist_approves_a_colleagues_plan_exactly_once(self):
        plan_id = self.drafted_plan(self.agronomist_a2)
        before = self.plan(plan_id)
        work = self.dumps(self.snapshot("agronomy_work_items"))
        response = self.approve(plan_id, self.agronomist_a)
        self.assertEqual(response.status_code, 200, response.text)
        body, plan = response.json(), self.plan(plan_id)
        self.assertEqual((body["plan_id"], body["status"], body["version"]),
                         (plan_id, "approved", before["version"] + 1))
        self.assertEqual((plan["status"], plan["version"], plan["approved_by_id"]),
                         ("approved", before["version"] + 1, self.agronomist_a.id))
        self.assertEqual(plan["created_by_id"], self.agronomist_a2.id)
        self.assertIsNotNone(plan["approved_at"])
        events = self.sql("SELECT actor_id,actor_key,version,detail FROM agronomy_events "
                          "WHERE plan_id=:id AND event_type='approve'", {"id": plan_id})
        self.assertEqual(len(events), 1)
        self.assertEqual((events[0]["actor_id"], events[0]["actor_key"], events[0]["version"]),
                         (self.agronomist_a.id, f"user:{self.agronomist_a.id}", plan["version"]))
        self.assertEqual((events[0]["detail"]["from_status"], events[0]["detail"]["to_status"]),
                         ("draft", "approved"))
        self.assertEqual(self.dumps(self.snapshot("agronomy_work_items")), work)

    def test_agronomist_approves_a_managers_plan(self):
        plan_id = self.drafted_plan(self.manager_a)
        response = self.approve(plan_id, self.agronomist_a)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.plan(plan_id)["approved_by_id"], self.agronomist_a.id)

    def test_stale_version_is_a_conflict_for_an_authorized_agronomist(self):
        plan_id = self.drafted_plan(self.manager_a)
        before = self.plan(plan_id)
        stale = self.approve(plan_id, self.agronomist_a, expected_version=before["version"] - 1)
        self.assertEqual(stale.status_code, 409, stale.text)
        plan = self.plan(plan_id)
        self.assertEqual((plan["status"], plan["version"], plan["approved_by_id"]),
                         ("draft", before["version"], None))
        self.assertEqual(self.plan_events(plan_id).count("conflict"), 1)
        self.assertEqual(self.approve(plan_id, self.agronomist_a).status_code, 200)

    def test_assigned_work_with_a_deadline_is_still_required(self):
        plan_id = self.drafted_plan(self.manager_a, work=False)
        self.assert_refused(plan_id, self.agronomist_a, status=409,
                            detail="Approval requires assigned work with deadlines")
        self.add_work(plan_id, self.manager_a, assigned=False)
        self.assert_refused(plan_id, self.agronomist_a, status=409,
                            detail="Approval requires assigned work with deadlines")

    def test_only_a_draft_or_rework_plan_can_be_approved(self):
        plan_id = self.drafted_plan(self.manager_a)
        self.assertEqual(self.approve(plan_id, self.agronomist_a).status_code, 200)
        self.assert_refused(plan_id, self.agronomist_a2, status=409,
                            detail="Plan cannot be approved in this state")

    def test_concurrent_agronomists_have_one_winner_and_one_conflict(self):
        from fastapi import HTTPException
        from schemas.closed_loop_agronomy import PlanCommand
        from services import closed_loop_agronomy

        plan_id = self.drafted_plan(self.manager_a)
        version = self.plan(plan_id)["version"]
        barrier = threading.Barrier(2)

        def approve(user):
            payload = PlanCommand(expected_version=version, reason=REASON, operation="approve")
            session = self.Session()
            barrier.wait()
            try:
                return closed_loop_agronomy.transition(session, user, plan_id, payload, f"t268-race-{user.id}")["status"]
            except HTTPException as error:
                return error.status_code
            finally:
                session.close()

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = sorted(map(str, pool.map(approve, (self.agronomist_a, self.agronomist_a2))))
        self.assertEqual(outcomes, ["409", "approved"])
        self.assertEqual(self.plan(plan_id)["version"], version + 1)
        events = self.plan_events(plan_id)
        self.assertEqual((events.count("approve"), events.count("conflict")), (1, 1))


class ReplayTests(ApprovalFlow):

    def stored_approval(self, plan_id, user, key):
        """What the release before AGR-01 committed: a stored success for any decision role."""
        from services import closed_loop_agronomy

        version = self.plan(plan_id)["version"]
        with mock.patch.object(closed_loop_agronomy, "approval_permission"):
            response = self.approve(plan_id, user, key=key, expected_version=version)
        self.assertEqual(response.status_code, 200, response.text)
        return version

    def assert_historic_approval_kept(self, plan_id, approver):
        plan = self.plan(plan_id)
        self.assertEqual((plan["status"], plan["approved_by_id"]), ("approved", approver.id))
        self.assertEqual(self.plan_events(plan_id).count("approve"), 1)

    def test_lost_response_retry_replays_the_stored_success(self):
        plan_id = self.drafted_plan(self.manager_a)
        version = self.plan(plan_id)["version"]
        first = self.approve(plan_id, self.agronomist_a, key="t268-retry-key", expected_version=version)
        self.assertEqual(first.status_code, 200, first.text)
        frozen = self.guarded()
        again = self.approve(plan_id, self.agronomist_a, key="t268-retry-key", expected_version=version)
        self.assertEqual((again.status_code, again.json()), (200, first.json()))
        self.assertEqual(self.guarded(), frozen)

    def test_changed_payload_on_a_used_key_is_still_a_key_conflict(self):
        plan_id = self.drafted_plan(self.manager_a)
        self.assertEqual(self.approve(plan_id, self.agronomist_a, key="t268-retry-key").status_code, 200)
        self.assert_refused(plan_id, self.agronomist_a, status=409, key="t268-retry-key",
                            detail="Idempotency key payload conflict")

    def test_replay_of_a_managers_historic_self_approval_is_refused(self):
        plan_id = self.drafted_plan(self.manager_a)
        version = self.stored_approval(plan_id, self.manager_a, "t268-legacy-key")
        self.assert_refused(plan_id, self.manager_a, key="t268-legacy-key", expected_version=version)
        self.assert_historic_approval_kept(plan_id, self.manager_a)

    def test_replay_of_an_agronomists_historic_self_approval_is_refused(self):
        plan_id = self.drafted_plan(self.agronomist_a2)
        version = self.stored_approval(plan_id, self.agronomist_a2, "t268-legacy-key")
        self.assert_refused(plan_id, self.agronomist_a2, detail=CREATOR_DENIED,
                            key="t268-legacy-key", expected_version=version)
        self.assert_historic_approval_kept(plan_id, self.agronomist_a2)

    def test_replay_of_an_admins_historic_approval_is_refused(self):
        plan_id = self.drafted_plan(self.manager_a)
        version = self.stored_approval(plan_id, self.admin, "t268-legacy-key")
        self.assert_refused(plan_id, self.admin, key="t268-legacy-key", expected_version=version)
        self.assert_historic_approval_kept(plan_id, self.admin)

    def test_replay_after_the_approver_lost_the_role_is_refused(self):
        plan_id = self.drafted_plan(self.manager_a)
        version = self.plan(plan_id)["version"]
        first = self.approve(plan_id, self.agronomist_a2, key="t268-role-key", expected_version=version)
        self.assertEqual(first.status_code, 200, first.text)
        self.sql("UPDATE users SET role='manager' WHERE id=:id", {"id": self.agronomist_a2.id})
        promoted = SimpleNamespace(id=self.agronomist_a2.id, role="manager",
                                   enterprise_id=self.enterprise_a, is_active=True)
        self.assert_refused(plan_id, promoted, key="t268-role-key", expected_version=version)
        self.assert_historic_approval_kept(plan_id, self.agronomist_a2)

    def test_replay_after_the_approver_left_the_tenant_is_not_found(self):
        plan_id = self.drafted_plan(self.manager_a)
        version = self.plan(plan_id)["version"]
        first = self.approve(plan_id, self.agronomist_a2, key="t268-moved-key", expected_version=version)
        self.assertEqual(first.status_code, 200, first.text)
        self.sql("UPDATE users SET enterprise_id=:enterprise WHERE id=:id",
                 {"enterprise": self.enterprise_b, "id": self.agronomist_a2.id})
        moved = SimpleNamespace(id=self.agronomist_a2.id, role="agronomist",
                                enterprise_id=self.enterprise_b, is_active=True)
        self.assert_refused(plan_id, moved, status=404, detail="Plan not found",
                            key="t268-moved-key", expected_version=version)


class ReworkApprovalTests(ApprovalFlow):

    def plan_in_rework(self, creator):
        plan_id = self.drafted_plan(creator)
        self.assertEqual(self.approve(plan_id, self.agronomist_a).status_code, 200)
        self.execute_work(plan_id, self.work)
        response = self.transition(plan_id, "rework", reason="Work did not solve the finding")
        self.assertEqual(response.status_code, 200, response.text)
        self.add_work(plan_id, self.manager_a)
        plan = self.plan(plan_id)
        self.assertEqual((plan["status"], plan["cycle"], plan["approved_by_id"]),
                         ("rework", 2, self.agronomist_a.id))
        return plan_id

    def test_rework_approval_follows_the_same_rule(self):
        plan_id = self.plan_in_rework(self.agronomist_a2)
        self.assert_refused(plan_id, self.agronomist_a2, detail=CREATOR_DENIED)
        self.assert_refused(plan_id, self.manager_a)
        self.assert_refused(plan_id, self.admin)
        self.assert_refused(plan_id, self.viewer_a, detail="Viewer is read-only")
        self.assert_refused(plan_id, self.agronomist_b, status=404, detail="Plan not found")
        version = self.plan(plan_id)["version"]
        self.assert_refused(plan_id, self.agronomist_a2, detail=CREATOR_DENIED, expected_version=version - 1)
        self.assertEqual(self.plan_events(plan_id).count("approve"), 1)

        response = self.approve(plan_id, self.agronomist_a3)
        self.assertEqual(response.status_code, 200, response.text)
        plan = self.plan(plan_id)
        self.assertEqual((plan["status"], plan["version"], plan["approved_by_id"]),
                         ("approved", version + 1, self.agronomist_a3.id))
        self.assertEqual(self.plan_events(plan_id).count("approve"), 2)

    def test_stale_version_on_rework_is_a_conflict_for_an_authorized_agronomist(self):
        plan_id = self.plan_in_rework(self.manager_a)
        version = self.plan(plan_id)["version"]
        stale = self.approve(plan_id, self.agronomist_a, expected_version=version - 1)
        self.assertEqual(stale.status_code, 409, stale.text)
        self.assertEqual(self.plan(plan_id)["status"], "rework")


class OtherCommandTests(ApprovalFlow):
    """AGR-01 narrows approval only; the other commands keep their permissions."""

    def command(self, plan_id, operation, user, reason="Decision recorded for this plan"):
        return self.client(user).post(f"/api/agronomy-plans/{plan_id}/transition", json={
            "expected_version": self.plan(plan_id)["version"], "reason": reason, "operation": operation,
        }, headers={"Idempotency-Key": self.key(operation)})

    def test_creator_keeps_edit_work_and_cancel(self):
        plan_id = self.drafted_plan(self.manager_a)
        plan = self.plan(plan_id)
        edited = self.client(self.manager_a).put(f"/api/agronomy-plans/{plan_id}", json={
            "expected_version": plan["version"], "reason": "Decision refined after review",
            "decision": plan["decision"], "objective": plan["objective"],
            "expected_outcome": plan["expected_outcome"], "priority": "high",
        }, headers={"Idempotency-Key": self.key("edit")})
        self.assertEqual(edited.status_code, 200, edited.text)
        self.add_work(plan_id, self.manager_a)
        response = self.command(plan_id, "cancel", self.manager_a)
        self.assertEqual((response.status_code, response.json()["status"]), (200, "cancelled"), response.text)

    def test_admin_keeps_cancel(self):
        plan_id = self.drafted_plan(self.manager_a)
        response = self.command(plan_id, "cancel", self.admin)
        self.assertEqual((response.status_code, response.json()["status"]), (200, "cancelled"), response.text)

    def test_replacement_plan_needs_its_own_independent_approval(self):
        plan_id = self.drafted_plan(self.manager_a)
        response = self.command(plan_id, "supersede", self.manager_a)
        self.assertEqual(response.status_code, 200, response.text)
        replacement = response.json()["superseding_plan_id"]
        self.assertEqual(self.plan(replacement)["created_by_id"], self.manager_a.id)
        self.add_work(replacement, self.manager_a)
        self.assert_refused(replacement, self.manager_a)
        self.assertEqual(self.approve(replacement, self.agronomist_a).status_code, 200)

    def test_approver_keeps_execution_of_assigned_work(self):
        plan_id = self.drafted_plan(self.manager_a)
        self.assertEqual(self.approve(plan_id, self.agronomist_a).status_code, 200)
        self.execute_work(plan_id, self.work)
        self.assertEqual(self.plan(plan_id)["status"], "pending_verification")
