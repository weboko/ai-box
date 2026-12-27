"""python3 -m unittest discover -s context/skills/source-watch/tests    (no network, no AI, no Telegram)"""
import json, os, sys, tempfile, unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

TMP = tempfile.TemporaryDirectory()
os.environ.update(SOURCE_WATCH_HOME=f"{TMP.name}/home", REPORTS_HOME=f"{TMP.name}/reports", WWW_ROOT=f"{TMP.name}/www",
                  SOURCE_WATCH_TELEGRAM_TOKEN="secret-token", SOURCE_WATCH_TELEGRAM_CHAT_ID="1", WWW_DOMAIN="example.org")
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bin"))
from sw import ai, config, due, engine, fetch, telegram

GOOD = {"relevant": True, "score": 50, "short": "Short.", "summary": "Summary.", "why": "Why.", "points": ["P"], "caveats": "", "date": ""}


def routine(name, sources, **top):
    d = config.HOME / "routines"
    d.mkdir(parents=True, exist_ok=True)
    lines = [f"{k} = {json.dumps(v)}" for k, v in {"at": "07:00", "timezone": "Europe/Warsaw", **top}.items()]
    for s in sources:
        lines += ["[[sources]]"] + [f"{k} = {json.dumps(v)}" for k, v in s.items()]
    (d / f"{name}.toml").write_text("\n".join(lines))
    return config.routine(name)


def feed(*n, body="Body. " * 100):
    return ("<rss><channel>" + "".join(f"<item><title>Item number {i}</title><link>https://x.test/{i}</link><description>{body}</description></item>"
                                       for i in n) + "</channel></rss>").encode()


class Due(unittest.TestCase):
    def at(self, text):
        return datetime.fromisoformat(text).replace(tzinfo=self.r["tz"])

    def setUp(self):
        self.r = routine("due", [])

    def src(self, **k):
        return {"on": "mon", "from_day": 1, "recheck_days": 0, **k}

    def test_slots(self):
        for s, now, want in [
            (self.src(every="day"), "2026-12-27T06:59", "2026-12-26T07:00"),
            (self.src(every="day"), "2026-12-27T07:00", "2026-12-27T07:00"),
            (self.src(every="week", on="fri"), "2026-12-27T12:00", "2026-12-25T07:00"),
            (self.src(every="week", on="mon"), "2026-12-28T06:00", "2026-12-21T07:00"),
            (self.src(every="month", from_day=31), "2027-02-28T08:00", "2027-02-28T07:00"),
            (self.src(every="month", from_day=15), "2027-01-10T08:00", "2026-12-15T07:00"),
            (self.src(every="quarter", from_day=20), "2027-01-10T08:00", "2026-10-20T07:00"),
            (self.src(every="quarter", from_day=20), "2027-01-20T08:00", "2027-01-20T07:00"),
            (self.src(every="quarter", from_day=45), "2027-05-20T08:00", "2027-05-15T07:00"),
            (self.src(every="year", from_day=50), "2027-01-10T08:00", "2026-02-19T07:00"),
        ]:
            with self.subTest(s=s, now=now):
                self.assertEqual(due.slot(s, self.r, self.at(now)), self.at(want))

    def test_missed_check_happens_later(self):
        s = self.src(every="month")
        st = {"tried": self.at("2026-11-01T07:00").isoformat(), "checked": self.at("2026-11-01T07:00").isoformat()}
        self.assertFalse(due.is_due(s, st, self.r, self.at("2026-11-30T23:00")))
        self.assertTrue(due.is_due(s, st, self.r, self.at("2026-12-09T15:00")))

    def test_quarterly_looks_weekly_until_found(self):
        s = self.src(every="quarter", from_day=20, recheck_days=7)
        st = {"tried": self.at("2027-01-20T07:01").isoformat(), "checked": self.at("2027-01-20T07:01").isoformat()}
        self.assertEqual(due.next_due(s, st, self.r, self.at("2027-01-20T08:00")), self.at("2027-01-27T07:00"))
        st["found"] = st["checked"]
        self.assertEqual(due.next_due(s, st, self.r, self.at("2027-01-20T08:00")), self.at("2027-04-20T07:00"))

    def test_broken_source_retries_daily(self):
        s = self.src(every="year")
        st = {"tried": self.at("2027-01-01T07:00").isoformat(), "failures": 1}
        self.assertFalse(due.is_due(s, st, self.r, self.at("2027-01-01T20:00")))
        self.assertTrue(due.is_due(s, st, self.r, self.at("2027-01-02T07:00")))


class Fetch(unittest.TestCase):
    def test_refuses_private_addresses(self):
        for u in ("http://127.0.0.1/", "http://localhost:8080/", "http://10.0.0.1/", "http://169.254.169.254/", "http://[::1]/", "file:///etc/passwd"):
            with self.subTest(u), self.assertRaises(fetch.SourceError):
                fetch.get(u)

    def test_same_address_same_item(self):
        a = fetch.item("http://www.x.test/a/?utm_source=n#top", "A")["id"]
        self.assertEqual(a, fetch.item("https://x.test/a", "B")["id"])
        self.assertNotEqual(a, fetch.item("https://x.test/a?id=2", "B")["id"])

    def test_page(self):
        p = fetch.Page("<nav>Menu</nav><a href='/m/1'><img alt=''>Real title</a><a href='/m/1'>More</a><script>x='<p>'</script>"
                       "<article><h1>Head</h1><p>" + "word " * 200 + "</p></article><footer>Foot</footer>", "https://x.test/")
        self.assertEqual(p.links, {"https://x.test/m/1": "Real title"})
        self.assertTrue(p.text.startswith("Head\nword"))
        self.assertNotIn("Foot", p.text)

    def test_atom(self):
        atom = b'<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>T &amp;amp; U</title><link rel="alternate" href="https://x.test/a"/><published>2026-01-02T03:04:05Z</published></entry></feed>'
        with mock.patch.object(fetch, "get", return_value=(atom, "", "https://x.test/")):
            i, = fetch.collect({"kind": "feed", "url": "u"}, {}, {"contact": ""}, [])
        self.assertEqual((i["title"], i["published"]), ("T & U", "2026-01-02"))

    def test_changes(self):
        st, s, r = {}, {"kind": "changes", "url": "https://x.test/", "name": "X"}, {"contact": ""}
        base = "<p>" + "old text " * 40 + "</p>"
        for extra, n in (("", 0), ("", 0), ("<p>A completely new paragraph about the next conference.</p>", 1)):
            with mock.patch.object(fetch, "get", return_value=((base + extra).encode(), "text/html", "https://x.test/")):
                self.assertEqual(len(fetch.collect(s, st, r, [])), n)


class Engine(unittest.TestCase):
    def setUp(self):
        self.name = "t" + self.id().split(".")[-1].replace("_", "-")[5:25].strip("-")
        self.r = routine(self.name, [{"name": "S", "kind": "feed", "url": "https://x.test/feed", "every": "day"}])
        self.now = datetime(2026, 12, 1, 8, tzinfo=self.r["tz"])
        self.listed, self.sent, self.asked = (1, 2), [], []
        self.down = self.tg_down = self.ai_down = False
        for m in (mock.patch.object(fetch, "get", self.get), mock.patch.object(engine, "ask", self.ask),
                  mock.patch.object(telegram, "send", self.send), mock.patch.object(engine, "log", lambda *a: None)):
            m.start()
            self.addCleanup(m.stop)

    def get(self, url, contact=""):
        if self.down:
            raise fetch.SourceError("HTTP 500 from x.test")
        return (feed(*self.listed), "text/xml", url) if url.endswith("feed") else (b"<p>" + b"text " * 200, "text/html", url)

    def ask(self, role, system, prompt, schema, tools=""):
        self.asked.append(role["model"])
        if self.ai_down:
            raise ai.AIError("limit reached")
        return ({"headline": "H", "overview": "O"} if "headline" in schema["properties"] else dict(GOOD)), 0.1

    def send(self, text):
        if self.tg_down:
            raise telegram.TelegramError("down")
        self.sent.append(text)

    def step(self, **after):
        """What the service does at a later moment. Returns the messages it sent."""
        self.now += timedelta(**after)
        self.sent = []
        job = engine.Routine(self.r, self.now)
        if job.has_work():
            job.run()
        return self.sent

    def test_only_new_items_once(self):
        self.assertEqual(self.step(), [])                 # first check only archives
        self.assertEqual(self.asked, [])
        self.assertEqual(self.step(days=1), [])           # nothing new: silent, no AI
        self.assertEqual(self.asked, [])
        self.listed = (3, 1, 2)
        msg, = self.step(days=1)
        self.assertIn("Item number 3", msg)
        self.assertNotIn("Item number 1", msg)
        self.assertIn("https://example.org/", msg)
        self.assertEqual(self.step(minutes=1), [])
        self.assertEqual(self.step(days=1), [])

    def test_telegram_down_sends_later(self):
        self.step()
        self.listed, self.tg_down = (3,), True
        self.step(days=1)
        n = len(self.asked)
        self.tg_down = False
        self.assertEqual(self.step(minutes=1), [])
        self.assertEqual(len(self.step(minutes=10)), 1)
        self.assertEqual(len(self.asked), n)              # not analysed again
        self.assertEqual(self.step(minutes=10), [])

    def test_ai_down(self):
        self.step()
        self.listed, self.ai_down = (3, 4), True
        self.assertEqual(self.step(days=1), [])
        self.assertEqual(self.step(minutes=5), [])        # waits an hour
        self.assertEqual(len(self.asked), 2)
        self.step(hours=1)
        self.assertIn("AI step fails: limit reached", self.step(hours=1)[0])
        self.assertEqual(self.step(hours=1), [])          # says so once
        self.ai_down = False
        self.assertIn("2 new", self.step(hours=1)[0])

    def test_ai_never_recovers(self):
        self.step()
        self.listed, self.ai_down = (3,), True
        self.step(days=1)
        for _ in range(4):
            self.step(hours=1)
        self.assertIn("Item number 3", self.step(hours=1)[0])   # title and link rather than nothing

    def test_broken_source_reported_once(self):
        self.step()
        self.down = True
        self.assertEqual(self.step(days=1), [])
        self.assertIn("S can't be read", "".join(self.step(days=1)).replace("&#x27;", "'"))
        self.assertEqual(self.step(days=1), [])
        self.down, self.listed = False, (3, 1, 2)
        self.assertIn("Item number 3", self.step(days=1)[0])

    def test_irrelevant_is_silent(self):
        self.step()
        self.listed = (3,)
        with mock.patch.dict(GOOD, relevant=False):
            self.assertEqual(self.step(days=1), [])
        slug = engine.Routine(self.r).st["slug"]
        self.assertIn("Item number 3", next(Path(TMP.name, "www").rglob(f"{slug}/index.html")).read_text())

    def test_heartbeat(self):
        self.step()
        self.assertEqual([m for _ in range(29) for m in self.step(days=1)], [])
        self.assertIn("Still working", self.step(days=1)[0])
        self.assertEqual(self.step(days=1), [])

    def test_limit_per_run(self):
        self.r["max_items_per_run"] = 2
        self.step()
        self.listed = (3, 4, 5)
        self.assertIn("2 new", self.step(days=1)[0])
        self.assertIn("1 new", self.step(days=1)[0])

    def test_changed_address_is_a_new_source(self):
        self.step()
        self.r["sources"][0]["url"], self.listed = "https://y.test/feed", (7, 8, 9)
        self.assertEqual(self.step(minutes=1), [])


class Output(unittest.TestCase):
    def test_message_always_fits(self):
        items = [{"id": str(n), "url": "https://x.test/" + "a" * 300, "title": "<b>&{{" + "t" * 300, "source": "S",
                  "analysis": {**GOOD, "short": "🙂&" * 400, "why": "<" * 900}} for n in range(9)]
        m = telegram.compose("T", {"overview": "o" * 700}, items, ["w" * 900] * 9, "https://x.test/p", 9)
        self.assertLessEqual(telegram.size(m), 4096)
        self.assertIn("more on the page", m)
        self.assertNotIn("<b>&{", m)

    def test_ai_gets_no_secrets(self):
        with tempfile.TemporaryDirectory() as d:
            fake = Path(d) / "claude"
            fake.write_text('#!/bin/sh\necho "{\\"structured_output\\":{\\"env\\":\\"$SOURCE_WATCH_TELEGRAM_TOKEN|$IS_SANDBOX\\",\\"args\\":\\"$3 $5\\"}}"\n')
            fake.chmod(0o755)
            with mock.patch.dict(os.environ, SOURCE_WATCH_CLAUDE=str(fake)):
                out, _ = ai.ask({"model": "m1", "effort": "low"}, "s", "p", {})
        self.assertEqual(out, {"env": "|1", "args": "m1 low"})

    def test_templates_are_valid(self):
        (config.HOME / "routines").mkdir(parents=True, exist_ok=True)
        (config.HOME / "routines/tpl.toml").write_text((config.SKILL / "templates/routine.toml").read_text())
        r = config.routine("tpl")
        self.assertEqual(r["models"]["analyse"]["effort"], "medium")

    def test_overrides(self):
        p = config.HOME / "routines/over.toml"
        p.write_text('at = "09:15"\n[models.analyse]\nmodel = "other"\n')
        r = config.routine("over")
        self.assertEqual(r["models"]["analyse"], {"model": "other", "effort": "medium"})
        p.write_text('at = "25:00"\n[[sources]]\nname = "A"\nkind = "links"\nurl = "u"\nevery = "fortnight"\n')
        with self.assertRaises(config.ConfigError) as e:
            config.routine("over")
        for part in ("at must be", "match regex", "every must be"):
            self.assertIn(part, str(e.exception))


if __name__ == "__main__":
    unittest.main()
