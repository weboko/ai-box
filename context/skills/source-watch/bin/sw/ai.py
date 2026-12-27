"""One Claude call: text in, checked JSON out. The model gets no tools (or only web search),
because what it reads comes from the internet and may contain instructions."""
import json, os, re, subprocess, tempfile

SECRET = re.compile(r"TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL", re.I)


class AIError(Exception):
    pass


def ask(role, system, prompt, schema, tools="", timeout=1200):
    """Returns (answer, cost in USD at list price)."""
    env = {k: v for k, v in os.environ.items() if not SECRET.search(k) or k == "CLAUDE_CODE_OAUTH_TOKEN"}
    env["IS_SANDBOX"] = "1"   # Claude refuses to start as root without it
    cmd = [os.environ.get("SOURCE_WATCH_CLAUDE", "claude"), "-p", "--model", role["model"], "--effort", role["effort"],
           "--tools", tools, "--safe-mode", "--strict-mcp-config", "--no-session-persistence",
           "--output-format", "json", "--json-schema", json.dumps(schema), "--system-prompt", system]
    with tempfile.TemporaryDirectory() as cwd:
        try:
            p = subprocess.run(cmd, input=prompt, capture_output=True, text=True, env=env, cwd=cwd, timeout=timeout)
        except FileNotFoundError:
            raise AIError("claude is not installed or not on PATH") from None
        except subprocess.TimeoutExpired:
            raise AIError(f"no answer after {timeout // 60} minutes") from None
    line = next((x for x in reversed(p.stdout.splitlines()) if x.startswith("{")), None)
    if not line:
        raise AIError((p.stderr or p.stdout or f"exit code {p.returncode}").strip()[-300:])
    out = json.loads(line)
    if out.get("is_error") or not isinstance(out.get("structured_output"), dict):
        raise AIError(str(out.get("result") or out.get("subtype") or "no answer")[:300])
    return out["structured_output"], out.get("total_cost_usd") or 0


def obj(**props):
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


STR = {"type": "string"}
