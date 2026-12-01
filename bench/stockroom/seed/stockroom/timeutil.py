from datetime import datetime, timedelta, timezone

RESERVATION_LIFETIME = timedelta(hours=48)


def parse_ts(text):
    """Parse an ISO 8601 time. A time without an offset is UTC."""
    if not isinstance(text, str) or "T" not in text:
        raise ValueError(f"bad time: {text!r}")
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def now_ts():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
