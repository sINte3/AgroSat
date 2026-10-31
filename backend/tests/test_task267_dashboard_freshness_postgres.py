"""TASK_267 (DATA-01): dashboard summary freshness on a real database.

``GET /api/dashboard/summary`` used to report ``last_updated = date.today()``.
Through the real application, the real ``require_enterprise_scope`` and a real
PostgreSQL schema, these tests prove that:

* ``latest_accepted_capture_date`` and the legacy ``last_updated`` are the
  capture date of the latest NDVI row of the caller's active fields that passes
  the canonical freshness contract (60 % valid pixels, measured cloud at most
  30 %, NULL cloud neutral), and ``computed_at`` is the computation time;
* inactive fields and newer rows with unusable measurements never supersede an
  accepted capture, and the capture fields are null when nothing qualifies;
* tenants never learn another enterprise's date, the admin global view covers
  every enterprise's active fields, and the cache keeps both apart;
* the existing totals keep their meaning. ``avg_ndvi`` still averages the
  newest stored row per field without a quality filter, so it can describe a
  newer (rejected) observation than the capture date does.

Redis is an in-memory client behind the real ``services.cache`` functions.
The guard and harness are ``task225_support``: an ``agrosat_h0a*`` database only.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from unittest.mock import patch

from sqlalchemy import event

from task225_support import Task225Base


T1 = datetime(2026, 10, 30, 8, 15, tzinfo=timezone.utc)
POLYGON = "POLYGON(({x} 39.900,{x2} 39.900,{x2} 39.905,{x} 39.905,{x} 39.900))"


class FakeRedis:
    """The three Redis calls services.cache makes, in memory."""

    def __init__(self):
        self.values = {}
        self.ttls = {}

    def get(self, key):
        return self.values.get(key)

    def setex(self, key, ttl, value):
        self.values[key] = value
        self.ttls[key] = ttl

    def delete(self, key):
        self.values.pop(key, None)


class DashboardFreshnessPostgresTests(Task225Base):

    def setUp(self):
        super().setUp()
        self.redis = FakeRedis()
        self.clock = T1
        for target, kwargs in (
            ("services.cache._client", {"return_value": self.redis}),
            ("api.dashboard.now", {"side_effect": lambda: self.clock}),
        ):
            patcher = patch(target, **kwargs)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.statements = []
        listener = lambda conn, cursor, statement, *args: self.statements.append(statement)
        event.listen(self.engine, "before_cursor_execute", listener)
        self.addCleanup(event.remove, self.engine, "before_cursor_execute", listener)

    # ── seed ────────────────────────────────────────────────────────────────

    def _seed(self):
        self._fields_seeded = 0
        self.one = self._enterprise("T267 Enterprise One", "T267E1")
        self.two = self._enterprise("T267 Enterprise Two", "T267E2")
        self.three = self._enterprise("T267 Enterprise Three", "T267E3")
        self.four = self._enterprise("T267 Enterprise Four", "T267E4")

        # Enterprise One, the C2 shape: three active fields, 167.4 ha, avg NDVI 0.5167.
        self.f1 = self._field(self.one, "T267 One A", 50.0)
        self.f2 = self._field(self.one, "T267 One B", 55.2)
        self.f3 = self._field(self.one, "T267 One C", 62.2)
        retired_one = self._field(self.one, "T267 One Retired", 80.0, active=False)
        self.ndvi(self.f1, date(2026, 9, 20), 0.40, valid=95.0)
        self.ndvi(self.f1, date(2026, 10, 13), 0.43, valid=88.0)
        self.ndvi(self.f1, date(2026, 10, 20), 0.45, valid=42.0)               # below 60 % valid
        self.ndvi(self.f2, date(2026, 10, 8), 0.50, valid=99.0, cloud=10.0)
        self.ndvi(self.f2, date(2026, 10, 22), 0.52, valid=97.0, cloud=55.0)   # measured cloud 55 %
        self.ndvi(self.f3, date(2026, 10, 13), 0.58, valid=60.0, cloud=30.0)   # both limits inclusive
        self.ndvi(retired_one, date(2026, 10, 25), 0.70, valid=100.0)          # accepted, inactive field
        for field_id, severity, active in (
            (self.f1, "critical", True), (self.f1, "critical", True), (self.f2, "warning", True),
            (self.f3, "info", True), (self.f1, "critical", False),
        ):
            self._alert(field_id, severity, active)

        # Enterprise Two: an older accepted scene under newer NaN, out-of-range
        # and null NDVI rows, and an active field without any observation.
        g1 = self._field(self.two, "T267 Two A", 40.0)
        self._field(self.two, "T267 Two B", 30.0)
        self.ndvi(g1, date(2026, 10, 2), 0.61, valid=90.0)
        self.ndvi(g1, date(2026, 10, 25), float("nan"), valid=100.0)
        self.ndvi(g1, date(2026, 10, 26), 1.4, valid=100.0)
        self.ndvi(g1, date(2026, 10, 27), None, valid=100.0)
        self._alert(g1, "warning", True)

        # Enterprise Three: an active field whose every observation fails the contract.
        h1 = self._field(self.three, "T267 Three A", 10.0)
        self.ndvi(h1, date(2026, 10, 15), 0.30, valid=20.0)
        self.ndvi(h1, date(2026, 10, 16), 0.35, valid=95.0, cloud=80.0)
        self.ndvi(h1, date(2026, 10, 17), 0.33, valid=None)

        # Enterprise Four: no observation on the active field; only a retired
        # field carries an accepted (and newer) one.
        self._field(self.four, "T267 Four A", 12.5)
        retired_four = self._field(self.four, "T267 Four Retired", 9.0, active=False)
        self.ndvi(retired_four, date(2026, 10, 14), 0.55, valid=100.0)

        self.admin = self._user(None, "admin", "t267-admin")
        self.manager_one = self._user(self.one, "manager", "t267-manager-one")
        self.agronomist_one = self._user(self.one, "agronomist", "t267-agronomist-one")
        self.viewer_one = self._user(self.one, "viewer", "t267-viewer-one")
        self.manager_two = self._user(self.two, "manager", "t267-manager-two")
        self.agronomist_two = self._user(self.two, "agronomist", "t267-agronomist-two")
        self.agronomist_three = self._user(self.three, "agronomist", "t267-agronomist-three")
        self.manager_four = self._user(self.four, "manager", "t267-manager-four")

    def _enterprise(self, name, code):
        return self.scalar(
            "INSERT INTO enterprises (name, code, is_active) VALUES (:name, :code, true) RETURNING id",
            {"name": name, "code": code})

    def _field(self, enterprise_id, name, area_ha, *, active=True):
        x = 65.000 + self._fields_seeded * 0.01
        self._fields_seeded += 1
        return self.scalar(
            "INSERT INTO fields (enterprise_id, name, code, geometry, area_ha, is_active) "
            "VALUES (:enterprise, :name, :code, ST_SetSRID(ST_GeomFromText(:polygon),4326), "
            ":area, :active) RETURNING id",
            {"enterprise": enterprise_id, "name": name, "code": name[-8:], "area": area_ha,
             "active": active, "polygon": POLYGON.format(x=f"{x:.3f}", x2=f"{x + 0.006:.3f}")},
        )

    def _alert(self, field_id, severity, active):
        self.sql(
            "INSERT INTO alerts (field_id, alert_type, severity, title, description, is_active, "
            "triggered_at) VALUES (:field, 'ndvi_drop', :severity, 'T267 alert', 'T267 synthetic', "
            ":active, now())",
            {"field": field_id, "severity": severity, "active": active})

    # ── helpers ─────────────────────────────────────────────────────────────

    def summary(self, user, **params):
        response = self.client(user).get("/api/dashboard/summary", params=params)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    @staticmethod
    def totals(result):
        return {key: result[key] for key in (
            "total_fields", "total_area_ha", "avg_ndvi", "active_alerts",
            "critical_alerts", "warning_alerts", "fields_no_data")}

    # ── capture date versus computation time ────────────────────────────────

    def test_capture_date_survives_a_later_computation(self):
        result = self.summary(self.manager_one)
        self.assertEqual(result["latest_accepted_capture_date"], "2026-10-13")
        self.assertEqual(result["last_updated"], "2026-10-13")
        self.assertEqual(result["computed_at"], "2026-10-30T08:15:00+00:00")
        self.assertEqual(datetime.fromisoformat(result["computed_at"]).utcoffset(), timedelta(0))
        self.assertEqual(len(self.statements), 1, self.statements)

    def test_enterprise_one_totals_match_the_c2_fixture(self):
        self.assertEqual(self.totals(self.summary(self.agronomist_one)), {
            "total_fields": 3, "total_area_ha": 167.4, "avg_ndvi": 0.5167,
            "active_alerts": 4, "critical_alerts": 2, "warning_alerts": 1, "fields_no_data": 0,
        })

    def test_inactive_fields_and_unusable_rows_do_not_supersede_the_accepted_capture(self):
        newest_stored = self.scalar(
            "SELECT max(n.captured_date) FROM ndvi_records n JOIN fields f ON f.id = n.field_id "
            "WHERE f.enterprise_id = :e", {"e": self.one})
        self.assertEqual(newest_stored, date(2026, 10, 25))
        self.assertEqual(self.summary(self.manager_one)["last_updated"], "2026-10-13")

        two = self.summary(self.manager_two)
        self.assertEqual(two["latest_accepted_capture_date"], "2026-10-02")
        self.assertEqual(two["last_updated"], "2026-10-02")
        self.assertEqual(self.totals(two), {
            "total_fields": 2, "total_area_ha": 70.0, "avg_ndvi": None,
            "active_alerts": 1, "critical_alerts": 0, "warning_alerts": 1, "fields_no_data": 2,
        })

    def test_no_qualifying_observation_yields_null_capture_dates(self):
        three = self.summary(self.agronomist_three)
        self.assertIsNone(three["latest_accepted_capture_date"])
        self.assertIsNone(three["last_updated"])
        self.assertEqual(three["computed_at"], "2026-10-30T08:15:00+00:00")
        # avg_ndvi keeps its legacy definition: the newest stored row, unfiltered.
        self.assertEqual(three["avg_ndvi"], 0.33)
        self.assertEqual(three["fields_no_data"], 0)

        four = self.summary(self.manager_four)
        self.assertIsNone(four["latest_accepted_capture_date"])
        self.assertIsNone(four["last_updated"])
        self.assertEqual(self.totals(four), {
            "total_fields": 1, "total_area_ha": 12.5, "avg_ndvi": None,
            "active_alerts": 0, "critical_alerts": 0, "warning_alerts": 0, "fields_no_data": 1,
        })

    # ── authorization scope ─────────────────────────────────────────────────

    def test_tenants_only_learn_their_own_enterprise_capture_date(self):
        for user in (self.manager_one, self.agronomist_one, self.viewer_one):
            self.assertEqual(self.summary(user)["last_updated"], "2026-10-13", user.role)
        for user in (self.manager_two, self.agronomist_two):
            result = self.summary(user, enterprise_id=self.one)
            self.assertEqual(result["latest_accepted_capture_date"], "2026-10-02", user.role)
            self.assertEqual(result["total_fields"], 2, user.role)

    def test_admin_global_view_covers_the_active_fields_of_every_enterprise(self):
        result = self.summary(self.admin)
        # Not 2026-10-25 / 2026-10-14: those are accepted rows of retired fields.
        self.assertEqual(result["latest_accepted_capture_date"], "2026-10-13")
        self.assertEqual(result["last_updated"], "2026-10-13")
        self.assertEqual(self.totals(result), {
            "total_fields": 7, "total_area_ha": 259.9, "avg_ndvi": 0.47,
            "active_alerts": 5, "critical_alerts": 2, "warning_alerts": 2, "fields_no_data": 3,
        })

    # ── cache ───────────────────────────────────────────────────────────────

    def test_cache_hit_and_miss_keep_dates_and_tenants_apart(self):
        first = self.summary(self.manager_one)
        self.assertEqual(len(self.statements), 1)
        self.ndvi(self.f3, date(2026, 10, 28), 0.59, valid=91.0)
        self.statements.clear()

        self.clock = T1 + timedelta(seconds=30)
        hit = self.summary(self.agronomist_one)
        self.assertEqual(self.statements, [])
        self.assertEqual(hit, first)
        self.assertEqual(hit["computed_at"], "2026-10-30T08:15:00+00:00")
        self.assertEqual(hit["last_updated"], "2026-10-13")

        two = self.summary(self.manager_two)
        self.assertEqual(two["latest_accepted_capture_date"], "2026-10-02")
        self.assertEqual(two["computed_at"], "2026-10-30T08:15:30+00:00")
        global_view = self.summary(self.admin)
        self.assertEqual(global_view["latest_accepted_capture_date"], "2026-10-28")
        self.assertEqual(len(self.statements), 2)
        self.assertEqual(sorted(self.redis.ttls.values()), [60, 60, 60])
        self.assertEqual(len(self.redis.values), 3)

        self.redis.values.clear()  # the 60-second TTL elapses
        self.clock = T1 + timedelta(minutes=2)
        expired = self.summary(self.viewer_one)
        self.assertEqual(expired["latest_accepted_capture_date"], "2026-10-28")
        self.assertEqual(expired["computed_at"], "2026-10-30T08:17:00+00:00")
