"""
Dashboard API — aggregate metrics with tenant isolation.
Harden: auth/tenant isolation/explicit SQL CTEs per TASK_007.

Freshness (TASK_267, DATA-01): ``computed_at`` is when this summary was
computed; ``latest_accepted_capture_date`` (and the legacy ``last_updated``) is
the capture date of the latest NDVI observation of the same active, scoped
fields that passes the canonical freshness contract. ``avg_ndvi`` keeps its
legacy definition (latest stored row per field, no quality filter), so the two
can describe different observations.
"""

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session
from sqlalchemy import text
from database import get_db
from models.monitoring import User
from services import observation_quality
from services.alert_severity import severity_sql
from services.cache import cache_get, cache_set, cache_delete_pattern
from api.auth import get_current_active_user
from api.dependencies import (
    require_enterprise_scope,
    normalize_role,
    is_tenant_role,
)

router = APIRouter(prefix="/api/dashboard", tags=["dashboard"])

_ACCEPTED_FRESHNESS_NDVI = observation_quality.accepted_observation_sql(
    value_column="ndvi.mean_ndvi",
    valid_pixels_column="ndvi.valid_pixels_pct",
    cloud_column="ndvi.cloud_cover_pct",
    minimum_valid_pixels_pct=observation_quality.MIN_VALID_PIXELS_FRESHNESS_PCT,
)


def now():
    return datetime.now(timezone.utc)


@router.get("/summary")
def get_summary(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
    effective_eid: int = Depends(require_enterprise_scope),
):
    """Сводка по кластеру или предприятию для главного дашборда.
    Admin: cluster-wide. Manager/agronomist/viewer: their own enterprise.
    """
    cache_key = f"dashboard:summary:{effective_eid or 'all'}"
    cached = cache_get(cache_key)
    # An entry written before TASK_267 carries a fabricated last_updated and no
    # computed_at; recompute instead of serving it for the rest of its TTL.
    if cached and "computed_at" in cached:
        return cached

    if effective_eid is not None:
        # Tenant view — one CTE query
        sql = text("""
            WITH field_stats AS (
                SELECT
                    f.id,
                    f.area_ha,
                    (SELECT ndvi.mean_ndvi
                     FROM ndvi_records ndvi
                     WHERE ndvi.field_id = f.id
                     ORDER BY ndvi.captured_date DESC
                     LIMIT 1) AS last_ndvi,
                    f.enterprise_id
                FROM fields f
                WHERE f.is_active = true AND f.enterprise_id = :eid
            ),
            alert_counts AS (
                SELECT
                    f.enterprise_id,
                    COUNT(*) FILTER (WHERE """ + severity_sql("a.severity") + """ = 'critical') AS critical_count,
                    COUNT(*) FILTER (WHERE """ + severity_sql("a.severity") + """ = 'warning') AS warning_count,
                    COUNT(*) AS active_total
                FROM alerts a
                JOIN fields f ON f.id = a.field_id
                WHERE a.is_active = true AND f.enterprise_id = :eid
                GROUP BY f.enterprise_id
            ),
            latest_accepted AS (
                SELECT MAX(ndvi.captured_date) AS capture_date
                FROM ndvi_records ndvi
                JOIN field_stats fs ON fs.id = ndvi.field_id
                WHERE """ + _ACCEPTED_FRESHNESS_NDVI + """
            )
            SELECT
                COALESCE((SELECT COUNT(*) FROM field_stats), 0) AS total_fields,
                COALESCE(SUM(fs.area_ha), 0) AS total_area_ha,
                AVG(fs.last_ndvi) AS avg_ndvi,
                COALESCE((SELECT active_total FROM alert_counts), 0) AS active_alerts_count,
                COALESCE((SELECT critical_count FROM alert_counts), 0) AS critical_alerts_count,
                COALESCE((SELECT warning_count FROM alert_counts), 0) AS warning_alerts_count,
                COALESCE((SELECT COUNT(*) FROM field_stats WHERE last_ndvi IS NULL), 0) AS no_data_fields_count,
                (SELECT capture_date FROM latest_accepted) AS latest_accepted_capture_date
            FROM field_stats fs
        """)
        row = db.execute(sql, {"eid": effective_eid}).fetchone()
    else:
        # Global view
        sql = text("""
            WITH field_stats AS (
                SELECT
                    f.id,
                    f.area_ha,
                    (SELECT ndvi.mean_ndvi
                     FROM ndvi_records ndvi
                     WHERE ndvi.field_id = f.id
                     ORDER BY ndvi.captured_date DESC
                     LIMIT 1) AS last_ndvi
                FROM fields f
                WHERE f.is_active = true
            ),
            alert_counts AS (
                SELECT
                    COUNT(*) FILTER (WHERE """ + severity_sql("severity") + """ = 'critical') AS critical_count,
                    COUNT(*) FILTER (WHERE """ + severity_sql("severity") + """ = 'warning') AS warning_count,
                    COUNT(*) AS active_total
                FROM alerts
                WHERE is_active = true
            ),
            latest_accepted AS (
                SELECT MAX(ndvi.captured_date) AS capture_date
                FROM ndvi_records ndvi
                JOIN field_stats fs ON fs.id = ndvi.field_id
                WHERE """ + _ACCEPTED_FRESHNESS_NDVI + """
            )
            SELECT
                COALESCE((SELECT COUNT(*) FROM field_stats), 0) AS total_fields,
                COALESCE(SUM(fs.area_ha), 0) AS total_area_ha,
                AVG(fs.last_ndvi) AS avg_ndvi,
                COALESCE((SELECT active_total FROM alert_counts), 0) AS active_alerts_count,
                COALESCE((SELECT critical_count FROM alert_counts), 0) AS critical_alerts_count,
                COALESCE((SELECT warning_count FROM alert_counts), 0) AS warning_alerts_count,
                COALESCE((SELECT COUNT(*) FROM field_stats WHERE last_ndvi IS NULL), 0) AS no_data_fields_count,
                (SELECT capture_date FROM latest_accepted) AS latest_accepted_capture_date
            FROM field_stats fs
        """)
        row = db.execute(sql).fetchone()

    capture_date = (
        row.latest_accepted_capture_date.isoformat()
        if row.latest_accepted_capture_date is not None else None
    )
    result = {
        "total_fields": row.total_fields,
        "total_area_ha": round(float(row.total_area_ha), 1) if row.total_area_ha else 0,
        "avg_ndvi": round(float(row.avg_ndvi), 4) if row.avg_ndvi is not None else None,
        "active_alerts": row.active_alerts_count,
        "critical_alerts": row.critical_alerts_count,
        "warning_alerts": row.warning_alerts_count,
        "fields_no_data": row.no_data_fields_count,
        "computed_at": now().isoformat(),
        "latest_accepted_capture_date": capture_date,
        # Legacy key: the satellite capture date, never the request date.
        "last_updated": capture_date,
    }
    cache_set(cache_key, result, ttl_seconds=60)
    return result
