"""One severity vocabulary for alerts (TASK_280).

The alerts table, the alerts API and every screen speak three levels:
``critical``, ``warning``, ``info``. The agronomic risk engine speaks four:
``critical``, ``high``, ``medium``, ``low``. Anything that writes or reads an
alert row goes through :func:`normalize_alert_severity` so the two never mix.
"""
from __future__ import annotations

ALERT_SEVERITIES = ("critical", "warning", "info")

_TO_ALERT_SEVERITY = {
    "critical": "critical",
    "extreme": "critical",
    "high": "warning",
    "warning": "warning",
    "moderate": "warning",
    "medium": "warning",
    "info": "info",
    "low": "info",
}


def normalize_alert_severity(value: object) -> str:
    """Map any known severity word to critical/warning/info.

    Unknown or empty values become ``warning``: an unrecognised signal must
    stay visible to a human rather than disappear or break a screen.
    """
    return _TO_ALERT_SEVERITY.get(str(value or "").strip().lower(), "warning")


def severity_sql(column: str = "a.severity") -> str:
    """SQL expression equal to normalize_alert_severity(column), for readers that count or sort in SQL.

    ``column`` is a trusted literal from our own code, never user input.
    """
    return (f"(CASE lower({column}) WHEN 'critical' THEN 'critical' WHEN 'extreme' THEN 'critical' "
            f"WHEN 'info' THEN 'info' WHEN 'low' THEN 'info' ELSE 'warning' END)")
