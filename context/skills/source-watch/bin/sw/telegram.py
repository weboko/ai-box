"""Sending messages through the user's own bot. The token comes from .env and never reaches an agent
run or a log."""
import html, json, os, secrets, time, urllib.error, urllib.request

from .config import HOME, load, save

LIMIT = 4096
LINK = HOME / "telegram.json"


class TelegramError(Exception):
    pass


def token():
    return os.environ.get("SOURCE_WATCH_TELEGRAM_TOKEN", "").strip()


def chat():
    return os.environ.get("SOURCE_WATCH_TELEGRAM_CHAT_ID", "").strip() or load(LINK, {}).get("chat_id")


def ready():
    return bool(token() and chat())


def api(method, wait=30, **args):
    base = os.environ.get("SOURCE_WATCH_TELEGRAM_API", "https://api.telegram.org")
    req = urllib.request.Request(f"{base}/bot{token()}/{method}", json.dumps(args).encode(), {"Content-Type": "application/json"})
    for last in (False, False, True):
        try:
            with urllib.request.urlopen(req, timeout=wait + 10) as r:
                return json.load(r)["result"]
        except urllib.error.HTTPError as e:
            try:
                body = json.loads(e.read())
            except ValueError:
                body = {}
            if e.code == 429 and not last:
                time.sleep(min(60, body.get("parameters", {}).get("retry_after", 5)))
                continue
            raise TelegramError(f"{method}: {e.code} {body.get('description', '')}") from None
        except (OSError, ValueError) as e:
            raise TelegramError(f"{method}: {getattr(e, 'reason', type(e).__name__)}") from None


def send(text):
    api("sendMessage", chat_id=chat(), text=text, parse_mode="HTML", link_preview_options={"is_disabled": True})


def connect(minutes=5):
    """Learn which chat to write to. The one-time code keeps a stranger who finds the bot from claiming it."""
    if not token():
        raise TelegramError("SOURCE_WATCH_TELEGRAM_TOKEN is not set (put it in .env and recreate the box)")
    code = secrets.token_hex(8)
    print(f"Open this link and press Start (waiting {minutes} minutes):\nhttps://t.me/{api('getMe')['username']}?start={code}", flush=True)
    offset, end = 0, time.time() + minutes * 60
    while time.time() < end:
        for u in api("getUpdates", wait=25, offset=offset, timeout=25, allowed_updates=["message"]):
            offset = u["update_id"] + 1
            m = u.get("message") or {}
            if m.get("text", "").strip() == f"/start {code}":
                save(LINK, {"chat_id": m["chat"]["id"]})
                api("getUpdates", offset=offset)
                send("Connected. New findings from your routines will arrive here.")
                print("Connected.")
                return
    raise TelegramError("nobody pressed Start in time; run it again")


def esc(s):
    return html.escape(str(s or "").strip())


def size(s):
    return len(s.encode("utf-16-le")) // 2   # how Telegram counts


def compose(title, run, items, warnings, url, max_items):
    """One message that always fits: items are dropped from the end, never cut in half."""
    good = [i for i in items if i["analysis"]["relevant"]]
    head = f"<b>{esc(title)}</b>" + (f" · {len(good)} new" if good else "")
    if good and run.get("overview"):
        head += f"\n{esc(run['overview'])}"
    tail = [f"⚠️ {esc(w)[:400]}" for w in warnings[:5]]
    blocks = []
    for i in good[:max_items]:
        a = i["analysis"]
        b = f"<b><a href=\"{html.escape(i['url'], quote=True)}\">{esc(i['title'][:200])}</a></b>\n<i>{esc(i['source'])}</i>"
        b += f"\n{esc(a['short'][:500])}" if a["short"] else ""
        b += f"\n→ {esc(a['why'][:400])}" if a["why"] else ""
        blocks.append(b)
    while True:
        rest = len(items) - len(blocks) if good else 0
        end = ([f"+ {rest} more on the page"] if rest and url else []) + tail
        if url and good:
            end.append(f"Read more: {esc(url)}")
        text = "\n\n".join([head, *blocks, *end])
        if size(text) <= LIMIT or not blocks:
            return text
        blocks.pop()
