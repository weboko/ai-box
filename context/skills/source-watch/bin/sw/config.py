"""Settings, routines and saved state. Everything lives in $SOURCE_WATCH_HOME (~/source-watch)."""
import json, os, re, tomllib
from datetime import time
from pathlib import Path
from zoneinfo import ZoneInfo

SKILL = Path(__file__).resolve().parents[2]
HOME = Path(os.environ.get("SOURCE_WATCH_HOME") or Path.home() / "source-watch")
KINDS = {"feed": "url", "links": "url", "changes": "url", "ai": "url", "search": "query", "sec": "cik"}
EVERY = ("day", "week", "month", "quarter", "year")
DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
EFFORTS = ("low", "medium", "high", "xhigh", "max")


class ConfigError(Exception):
    pass


def read_toml(path):
    try:
        return tomllib.loads(path.read_text())
    except tomllib.TOMLDecodeError as e:
        raise ConfigError(f"{path}: {e}") from None


def merge(base, over):
    out = dict(base)
    for k, v in over.items():
        out[k] = merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def settings():
    cfg = read_toml(SKILL / "templates/config.toml")
    mine = HOME / "config.toml"
    return merge(cfg, read_toml(mine)) if mine.exists() else cfg


def names():
    return sorted(p.stem for p in (HOME / "routines").glob("*.toml"))


def routine(name):
    """One routine with the general settings filled in, checked."""
    path = HOME / "routines" / f"{name}.toml"
    if not path.exists():
        raise ConfigError(f"no routine '{name}' (have: {', '.join(names()) or 'none'})")
    r = merge(settings(), read_toml(path))
    bad = []
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,29}", name):
        bad.append("the file name must be short: lowercase letters, digits and hyphens")
    r["name"] = name
    r.setdefault("title", name)
    r.setdefault("interests", "")
    try:
        r["time"] = time.fromisoformat(r.get("at", ""))
    except (ValueError, TypeError):
        bad.append('at must be a time in quotes, like "07:00"')
    try:
        r["tz"] = ZoneInfo(r["timezone"])
    except Exception:
        bad.append(f"unknown timezone {r['timezone']!r}")
    for role in ("scrape", "analyse"):
        if r["models"][role]["effort"] not in EFFORTS:
            bad.append(f"models.{role}.effort must be one of {', '.join(EFFORTS)}")
    seen = set()
    for s in r.setdefault("sources", []):
        n = s.setdefault("name", "")
        if not n or n in seen:
            bad.append(f"every source needs its own name ({n or 'one has none'})")
        seen.add(n)
        kind = s.get("kind")
        if kind not in KINDS:
            bad.append(f"{n}: kind must be one of {', '.join(KINDS)}")
        elif not s.get(KINDS[kind]):
            bad.append(f"{n}: kind {kind} needs {KINDS[kind]}")
        if kind == "links":
            try:
                re.compile(s["match"])
            except (KeyError, re.error) as e:
                bad.append(f"{n}: kind links needs a valid match regex ({e})")
        if kind == "sec" and not s.get("forms"):
            bad.append(f"{n}: kind sec needs forms")
        if s.get("every") not in EVERY:
            bad.append(f"{n}: every must be one of {', '.join(EVERY)}")
        if s.setdefault("on", "mon") not in DAYS:
            bad.append(f"{n}: on must be one of {', '.join(DAYS)}")
        fd = s.setdefault("from_day", 1)
        if not isinstance(fd, int) or not 1 <= fd <= {"quarter": 90, "year": 365}.get(s.get("every"), 31):
            bad.append(f"{n}: from_day is outside the period")
        s.setdefault("recheck_days", 7 if s.get("every") in ("quarter", "year") else 0)
    if bad:
        raise ConfigError(f"{path}:\n  - " + "\n  - ".join(bad))
    return r


def load(path, default):
    return json.loads(path.read_text()) if path.exists() else default


def save(path, data):
    """Written aside and swapped in, so a crash never leaves half a file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.touch(mode=0o600)
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1))
    tmp.replace(path)
