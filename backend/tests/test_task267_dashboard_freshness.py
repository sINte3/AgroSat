"""TASK_267 (DATA-01): dashboard summary freshness semantics, without a database.

``GET /api/dashboard/summary`` used to return ``last_updated = date.today()``,
which told the dashboard that today's satellite image had arrived. The summary
now separates ``computed_at`` (when the summary was computed) from
``latest_accepted_capture_date`` (the capture date of the latest NDVI
observation of the scoped active fields that passes the canonical freshness
contract), and the legacy ``last_updated`` carries that capture date.

The database is a mock that records the bound SQL; Redis is an in-memory client
behind the real ``services.cache`` functions, so the JSON round trip, physical
key and TTL are the production ones. The real-database proof is
``test_task267_dashboard_freshness_postgres.py``.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
import json
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

from api import dashboard
from services import cache, observation_quality


CAPTURED = date(2026, 10, 13)
COMPUTED = datetime(2026, 10, 30, 8, 15, tzinfo=timezone.utc)

CANONICAL_PREDICATE = observation_quality.accepted_observation_sql(
    value_column="ndvi.mean_ndvi",
    valid_pixels_column="ndvi.valid_pixels_pct",
    cloud_column="ndvi.cloud_cover_pct",
    minimum_valid_pixels_pct=observation_quality.MIN_VALID_PIXELS_FRESHNESS_PCT,
)


def summary_row(capture_date=CAPTURED, **overrides):
    values = {
        "total_fields": 3,
        "total_area_ha": 167.4,
        "avg_ndvi": 0.516666,
        "active_alerts_count": 4,
        "critical_alerts_count": 2,
        "warning_alerts_count": 1,
        "no_data_fields_count": 0,
        "latest_accepted_capture_date": capture_date,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def physical(key):
    """The environment-scoped Redis key services.cache writes for ``key``."""
    return cache._physical_key(key)


def mock_db(*rows):
    db = MagicMock()
    db.execute.return_value.fetchone.side_effect = list(rows)
    return db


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


class DashboardFreshnessCase(unittest.TestCase):

    def setUp(self):
        self.redis = FakeRedis()
        patcher = patch("services.cache._client", return_value=self.redis)
        patcher.start()
        self.addCleanup(patcher.stop)

    def summary(self, db, eid, at=COMPUTED):
        with patch("api.dashboard.now", return_value=at):
            return dashboard.get_summary(db=db, current_user=MagicMock(), effective_eid=eid)

    def bound_sql(self, db):
        args = db.execute.call_args.args
        return str(args[0]), (args[1] if len(args) > 1 else None)


class QueryContractTests(DashboardFreshnessCase):

    def test_endpoint_reuses_the_canonical_freshness_predicate(self):
        self.assertEqual(dashboard._ACCEPTED_FRESHNESS_NDVI, CANONICAL_PREDICATE)
        self.assertIn("ndvi.valid_pixels_pct >= 60.0", CANONICAL_PREDICATE)
        self.assertIn("ndvi.cloud_cover_pct IS NULL", CANONICAL_PREDICATE)
        self.assertIn("ndvi.cloud_cover_pct <= 30.0", CANONICAL_PREDICATE)

    def test_tenant_capture_date_comes_from_scoped_active_fields_in_one_query(self):
        db = mock_db(summary_row())
        self.summary(db, 7)
        sql, params = self.bound_sql(db)
        self.assertEqual(db.execute.call_count, 1)
        self.assertEqual(params, {"eid": 7})
        self.assertIn("WHERE f.is_active = true AND f.enterprise_id = :eid", sql)
        latest = sql[sql.index("latest_accepted AS ("):]
        self.assertIn("JOIN field_stats fs ON fs.id = ndvi.field_id", latest)
        self.assertIn("WHERE " + CANONICAL_PREDICATE, latest)
        self.assertIn("MAX(ndvi.captured_date)", latest)

    def test_global_capture_date_uses_the_same_predicate_without_a_tenant_filter(self):
        db = mock_db(summary_row())
        self.summary(db, None)
        sql, params = self.bound_sql(db)
        self.assertEqual(db.execute.call_count, 1)
        self.assertIsNone(params)
        self.assertNotIn(":eid", sql)
        self.assertIn("WHERE f.is_active = true", sql)
        latest = sql[sql.index("latest_accepted AS ("):]
        self.assertIn("JOIN field_stats fs ON fs.id = ndvi.field_id", latest)
        self.assertIn("WHERE " + CANONICAL_PREDICATE, latest)


class ResponseContractTests(DashboardFreshnessCase):

    def test_capture_date_and_computation_time_are_distinct_fields(self):
        result = self.summary(mock_db(summary_row()), 7)
        self.assertEqual(result["latest_accepted_capture_date"], "2026-10-13")
        self.assertEqual(result["last_updated"], "2026-10-13")
        self.assertEqual(result["computed_at"], "2026-10-30T08:15:00+00:00")
        computed = datetime.fromisoformat(result["computed_at"])
        self.assertEqual(computed.utcoffset(), timedelta(0))

    def test_computed_at_is_the_real_generation_time_in_utc(self):
        before = datetime.now(timezone.utc)
        result = dashboard.get_summary(
            db=mock_db(summary_row()), current_user=MagicMock(), effective_eid=7)
        after = datetime.now(timezone.utc)
        computed = datetime.fromisoformat(result["computed_at"])
        self.assertIsNotNone(computed.tzinfo)
        self.assertEqual(computed.utcoffset(), timedelta(0))
        self.assertLessEqual(before, computed)
        self.assertLessEqual(computed, after)
        self.assertEqual(result["last_updated"], "2026-10-13")
        self.assertNotEqual(result["last_updated"], date.today().isoformat())

    def test_no_qualifying_observation_reports_null_capture_dates(self):
        result = self.summary(mock_db(summary_row(capture_date=None)), 7)
        self.assertIsNone(result["latest_accepted_capture_date"])
        self.assertIsNone(result["last_updated"])
        self.assertEqual(result["computed_at"], "2026-10-30T08:15:00+00:00")

    def test_existing_fields_keep_their_meaning(self):
        result = self.summary(mock_db(summary_row()), 7)
        self.assertEqual(result, {
            "total_fields": 3,
            "total_area_ha": 167.4,
            "avg_ndvi": 0.5167,
            "active_alerts": 4,
            "critical_alerts": 2,
            "warning_alerts": 1,
            "fields_no_data": 0,
            "computed_at": "2026-10-30T08:15:00+00:00",
            "latest_accepted_capture_date": "2026-10-13",
            "last_updated": "2026-10-13",
        })


class CacheContractTests(DashboardFreshnessCase):

    def test_cache_hit_keeps_the_original_computation_time_and_capture_date(self):
        db = mock_db(summary_row(), summary_row(capture_date=date(2026, 10, 28)))
        first = self.summary(db, 7)
        second = self.summary(db, 7, at=COMPUTED + timedelta(seconds=30))
        self.assertEqual(db.execute.call_count, 1)
        self.assertEqual(second, first)
        self.assertEqual(second["computed_at"], "2026-10-30T08:15:00+00:00")
        self.assertEqual(second["latest_accepted_capture_date"], "2026-10-13")
        self.assertEqual(self.redis.ttls, {physical("dashboard:summary:7"): 60})

    def test_cache_keys_never_mix_enterprises_or_global_scope(self):
        db = mock_db(
            summary_row(),
            summary_row(capture_date=date(2026, 10, 2)),
            summary_row(capture_date=date(2026, 10, 20)),
        )
        tenant_a = self.summary(db, 7)
        tenant_b = self.summary(db, 9)
        global_view = self.summary(db, None)
        self.assertEqual(db.execute.call_count, 3)
        self.assertEqual(tenant_a["last_updated"], "2026-10-13")
        self.assertEqual(tenant_b["last_updated"], "2026-10-02")
        self.assertEqual(global_view["last_updated"], "2026-10-20")
        self.assertEqual(set(self.redis.values), {
            physical("dashboard:summary:7"),
            physical("dashboard:summary:9"),
            physical("dashboard:summary:all"),
        })
        self.assertEqual(self.summary(db, 9)["last_updated"], "2026-10-02")
        self.assertEqual(db.execute.call_count, 3)

    def test_pre_task267_cache_entry_is_recomputed_not_served(self):
        key = physical("dashboard:summary:7")
        self.redis.values[key] = json.dumps({
            "total_fields": 3, "total_area_ha": 167.4, "avg_ndvi": 0.5167,
            "active_alerts": 4, "critical_alerts": 2, "warning_alerts": 1,
            "fields_no_data": 0, "last_updated": "2026-10-30",
        })
        db = mock_db(summary_row())
        result = self.summary(db, 7)
        self.assertEqual(db.execute.call_count, 1)
        self.assertEqual(result["last_updated"], "2026-10-13")
        self.assertEqual(json.loads(self.redis.values[key])["computed_at"],
                         "2026-10-30T08:15:00+00:00")


if __name__ == "__main__":
    unittest.main()
