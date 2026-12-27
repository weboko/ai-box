"""The routine's web page: one create-report longread, rewritten from the archive after every check,
always at the same address."""
import html, json, os, re, subprocess
from datetime import datetime
from itertools import groupby

from .config import SKILL
from .due import next_due, when

SCRIPTS = SKILL.parent / "create-report/scripts"
FULL_RUNS = 12      # newest runs shown in full; older ones as a list

CSS = """.wi{border-top:1px solid var(--rule);padding:1.25rem 0 .5rem}.wi h3{margin:0 0 .3rem;font:700 1.35rem/1.25 var(--serif);letter-spacing:0;text-transform:none;color:var(--ink)}
.wi-meta,.wi-note{font:.85rem/1.5 var(--font);color:var(--ink-3);margin:0 0 .6rem}
.wi-why{border-left:3px solid var(--accent);padding-left:.9rem}
.wi,.wl,td{overflow-wrap:anywhere}.wl{font:.92rem/1.5 var(--font);padding-left:1.2rem}.wl li{margin-bottom:.5rem}
.wl span{color:var(--ink-3)}.bad{color:var(--bad);font-weight:600}"""


class PublishError(Exception):
    pass


def esc(s):
    return html.escape(str(s or "").strip()).replace("{", "&#123;")   # publish.sh rejects {{


def link(i):
    return f'<a href="{esc(i["url"])}" rel="noopener noreferrer">{esc(i["title"])}</a>'


def nice(text, tz=None):
    d = when(text)
    d = d.astimezone(tz) if d and tz else d
    return f"{d.day} {d:%b %Y}" if d else "—"


def full(i):
    a = i["analysis"]
    out = [f'<article class="wi" id="i-{i["id"]}"><h3>{link(i)}</h3>',
           f'<p class="wi-meta">{esc(i["source"])}' + (f' · published {nice(i["published"])}' if i["published"] else "") + "</p>",
           f"<p>{esc(a['summary'])}</p>" if a["summary"] else ""]
    if a["why"]:
        out.append(f'<p class="wi-why"><strong>Why it matters.</strong> {esc(a["why"])}</p>')
    if a["points"] or a["caveats"]:
        out.append(f'<div class="deeper" id="d-{i["id"]}" data-label="key points">')
        if a["points"]:
            out.append("<ul>" + "".join(f"<li>{esc(p)}</li>" for p in a["points"]) + "</ul>")
        if a["caveats"]:
            out.append(f"<p><strong>Keep in mind.</strong> {esc(a['caveats'])}</p>")
        out.append("</div>")
    if i.get("note"):
        out.append(f'<p class="wi-note">Based on {esc(i["note"]).removeprefix("only ")}.</p>')
    return "\n".join(x for x in out if x) + "</article>"


def short(items):
    return '<ul class="wl">' + "".join(
        f"<li>{link(i)} <span>· {esc(i['source'])}" + (f" · {nice(i['published'])}" if i["published"] else "") + "</span>"
        + (f"<br>{esc(i['analysis']['short'])}" if i.get("analysis") and i["analysis"]["short"] else "") + "</li>" for i in items) + "</ul>"


def section(id, title, lede, body):
    return f'<section class="sec" id="{id}" data-title="{esc(title)}"><h2>{esc(title)}</h2>\n<p class="lede">{lede}</p>\n{body}\n</section>'


def split(run, items):
    its = [items[x] for x in run["items"] if x in items]
    return [i for i in its if i["analysis"]["relevant"]], [i for i in its if not i["analysis"]["relevant"]]


def render(r, st, items, runs, now):
    runs = runs[::-1]
    latest = next((x for x in runs if split(x, items)[0]), None)
    total = sum(len(x["items"]) for x in runs)
    out = []
    if latest:
        tldr = f'<p class="lede">{esc(latest["headline"])}</p><p>{esc(latest["overview"])}</p>' + \
               '<ul class="wl">' + "".join(f'<li><a href="#i-{i["id"]}">{esc(i["title"])}</a>: {esc(i["analysis"]["short"])}</li>'
                                          for i in split(latest, items)[0]) + "</ul>"
        name = f"Latest, {nice(latest['at'], r['tz'])}"
    else:
        tldr = '<p class="lede">Nothing new yet.</p><p>The sources below are being watched. New items appear here as they are published.</p>'
        name = "Latest"
    out.append(f'<section class="tldr sec" id="tldr" data-title="{name}"><h2>{name}</h2>{tldr}</section>')
    for x in runs[:FULL_RUNS]:
        good, rest = split(x, items)
        body = "\n".join(map(full, good))
        if rest:
            body += "<h3>Also new, less relevant</h3>" + short(rest)
        # Everything in the newest run is already introduced at the top of the page.
        lede = f"{len(good)} worth reading, {len(rest)} less relevant." if x is latest else esc(x["headline"])
        out.append(section(f"run-{x['id']}", nice(x["at"], r["tz"]), lede, body))
    older = [i for x in runs[FULL_RUNS:] for i in split(x, items)[0] + split(x, items)[1]]
    first = sorted((i for i in items.values() if i["status"] == "archive"), key=lambda i: i["source"])
    if older or first:
        body = ""
        for month, group in groupby(older, key=lambda i: i["seen"][:7]):
            body += f'<div class="deeper" id="m-{month}" data-label="{datetime.strptime(month, "%Y-%m"):%B %Y}">{short(group)}</div>'
        for n, (src, group) in enumerate(groupby(first, key=lambda i: i["source"])):
            group = list(group)
            more = f"<p>…and {len(group) - 40} more.</p>" if len(group) > 40 else ""
            body += f'<div class="deeper" id="a-{n}" data-label="{esc(src)} ({len(group)})">{short(group[:40])}{more}</div>'
        out.append(section("archive", "Archive", "; ".join(
            x for x in (f"{len(older)} earlier findings" if older else "", f"{len(first)} items that were already there when watching began" if first else "") if x) + ".", body))
    rows = ""
    for s in r["sources"]:
        ss = st["sources"].get(s["name"], {})
        nxt = next_due(s, ss, r, now)
        page = f'<a href="{esc(s["url"])}" rel="noopener noreferrer">{esc(s["name"])}</a>' if s.get("url", "").startswith("http") else esc(s["name"])
        state = f'<span class="bad">Can’t be read: {esc(ss["error"])[:160]}</span>' if ss.get("failures") else "OK"
        rows += f"<tr><th>{page}</th><td>{esc(s['every'])}</td><td>{nice(ss.get('checked'), r['tz'])}</td><td>{nice(nxt and nxt.isoformat(), r['tz'])}</td><td>{state}</td></tr>"
    out.append(section("sources", "Sources", f"{len(r['sources'])} watched.",
        '<div class="table-wrap"><table class="compare"><thead><tr><th>Source</th><th>Every</th><th>Checked</th><th>Next</th><th>State</th></tr></thead>'
        f"<tbody>{rows}</tbody></table></div>"))
    title, stamp = esc(r["title"]), f"{now.astimezone(r['tz']):%Y-%m-%d %H:%M}"
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title}</title><meta name="description" content="New material from watched sources."><meta name="robots" content="noindex">
<script>document.documentElement.className += " js";</script>
<link rel="stylesheet" href="assets/core/core.css"><link rel="stylesheet" href="assets/template/template.css"><style>{CSS}</style>
<script defer src="assets/core/core.js"></script><script defer src="assets/core/charts.js"></script><script defer src="assets/template/template.js"></script>
</head><body id="top"><a class="skip" href="#article">Skip to article</a><div class="layout"><nav class="toc" id="toc" aria-label="Contents"></nav>
<main id="article" class="article"><header class="masthead"><h1>{title}</h1>
<p class="dek">New material from {len(r['sources'])} watched sources, summarised as it appears.</p>
<p class="byline"><span>Updated <time datetime="{stamp}">{stamp}</time> · {total} found so far</span></p></header>
{chr(10).join(out)}
<footer class="colophon"><p>Summaries are written by AI; follow the links for the originals. <a href="#top">↑ Back to top</a></p></footer>
</main></div></body></html>
"""


def _run(script, *args):
    # The page is generated from one fixed layout, so publish.sh's browser check adds nothing here,
    # and an article that mentions "Infinity" would fail it.
    env = {**os.environ, "PUBLISH_SKIP_CHECK": "1"}
    p = subprocess.run(["bash", str(SCRIPTS / script), *args], capture_output=True, text=True, env=env, timeout=600)
    if p.returncode:
        raise PublishError((p.stderr or p.stdout).strip()[-500:])
    return p.stdout


def publish(r, st, items, runs, now):
    """Rewrites and publishes the page. Remembers its report in st["slug"]; returns the address."""
    reports = os.environ.get("REPORTS_HOME") or os.path.expanduser("~/reports")
    if not st.get("slug") or not os.path.isdir(f"{reports}/{st['slug']}/site"):
        st["slug"] = re.search(r"^slug:\s+(\S+)", _run("new-report.sh", r["title"], "longread", f"watch-{r['name']}"), re.M)[1]
    ws = f"{reports}/{st['slug']}"
    with open(f"{ws}/site/index.html", "w") as f:
        f.write(render(r, st, items, runs, now))
    with open(f"{ws}/site/report.json") as f:
        meta = json.load(f)
    latest = next((x for x in reversed(runs) if split(x, items)[0]), None)
    meta.update(title=r["title"], tldr=latest["headline"] if latest else "Nothing new yet.", tags=["source-watch"],
                model=r["models"]["analyse"]["model"], agent="source-watch")
    with open(f"{ws}/site/report.json", "w") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    note = f"# {r['title']}\n\nGenerated by the source-watch skill from ~/source-watch/routines/{r['name']}.toml.\nEvery check rewrites it.\nDon't edit it by hand.\n"
    for name in ("prompt.md", "brief.md"):
        with open(f"{ws}/{name}", "w") as f:
            f.write(note)
    out = _run("publish.sh", st["slug"])
    # A share link ("public: …") opens without the owner's login, so prefer it when there is one.
    m = re.search(r"^public: (https?://\S+)", out, re.M) or re.search(r"^(https?://\S+)", out, re.M)
    return m[1] if m else ""
