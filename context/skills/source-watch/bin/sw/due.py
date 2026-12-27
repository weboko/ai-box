"""When a source is due. Worked out from its last check rather than from a timer, so a check
missed while the box was off happens as soon as it is back."""
from calendar import monthrange
from datetime import date, datetime, timedelta

from .config import DAYS


def _at(day, r):
    return datetime.combine(day, r["time"], r["tz"])


def _anchor(day, s):
    """First day to check in the period that contains `day`."""
    every, n = s["every"], s["from_day"]
    if every == "day":
        return day
    if every == "week":
        return day - timedelta((day.weekday() - DAYS.index(s["on"])) % 7)
    if every == "month":
        return day.replace(day=min(n, monthrange(day.year, day.month)[1]))
    first = date(day.year, 1 if every == "year" else (day.month - 1) // 3 * 3 + 1, 1)
    return first + timedelta(n - 1)


def slot(s, r, now):
    """The latest moment, up to now, when this source should have been checked."""
    day = now.astimezone(r["tz"]).date()
    got = _at(_anchor(day, s), r)
    if got > now:   # this period hasn't got there yet, so the previous one counts
        back = {"day": day, "week": _anchor(day, s) - timedelta(6), "month": day.replace(day=1),
                "quarter": date(day.year, (day.month - 1) // 3 * 3 + 1, 1), "year": date(day.year, 1, 1)}[s["every"]]
        got = _at(_anchor(back - timedelta(1), s), r)
    return got


def today(r, now):
    """The routine's latest daily run time, up to now."""
    day = now.astimezone(r["tz"]).date()
    return _at(day, r) if _at(day, r) <= now else _at(day - timedelta(1), r)


def when(text):
    return datetime.fromisoformat(text) if text else None


def is_due(s, st, r, now):
    tried, checked, found = when(st.get("tried")), when(st.get("checked")), when(st.get("found"))
    if not tried:
        return True                             # new source: fill its archive right away
    if st.get("failures"):
        return tried < today(r, now)            # try a broken source once a day
    due = slot(s, r, now)
    if checked < due:
        return True
    if s["recheck_days"] and (not found or found < due):
        again = checked.astimezone(r["tz"]).date() + timedelta(s["recheck_days"])
        return now >= _at(again, r)
    return False


def next_due(s, st, r, now):
    if is_due(s, st, r, now):
        return now
    day = now.astimezone(r["tz"]).date()
    for n in range(0, 800):
        t = _at(day + timedelta(n), r)
        if t > now and is_due(s, st, r, t):
            return t
