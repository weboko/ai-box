// Runs the real gateway, Caddy, `web` command and publish.sh against a throwaway home.
//   node --test web/test/web.test.mjs
// Needs Linux with node 22, caddy, jq and util-linux; no Docker.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { COOKIE, createGateway, safeNext } from "../gateway.mjs";
import { AttemptLimiter, addressKey } from "../limiter.mjs";
import { Store } from "../state.mjs";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const skill = join(here, "../../context/skills/create-report");
const PASSWORD = "correct horse battery";
const DAY = 24 * 3600 * 1000;

let home, www, store, env, caddy, filesPort, gateway, port;
let clock = 0; // added to the real time by the gateway under test
let cookie;

const freePort = () => new Promise((done) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port: p } = s.address(); s.close(() => done(p)); });
});
async function put(path, text) {
  const file = join(www, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}
const report = (path, title = path) => Promise.all([
  put(`${path}/index.html`, `<title>${title}</title><link rel=stylesheet href="assets/a.css">`),
  put(`${path}/assets/a.css`, "body{}"),
  put(`${path}/report.json`, JSON.stringify({ title, date: "2026-01-01", tldr: "x" })),
]);

// Plain http.request sends the path exactly as written, dots and all.
function ask(path, { method = "GET", headers = {}, body, on = port } = {}) {
  return new Promise((done, fail) => {
    const req = http.request({ host: "127.0.0.1", port: on, path, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c)).on("end", () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", fail).end(body);
  });
}
const PAGE = { accept: "text/html" };
const owner = (path, o = {}) => ask(path, { ...o, headers: { ...PAGE, cookie, ...o.headers } });
const login = (password, { next = "/", headers = {}, on } = {}) => ask("/_box/login", {
  method: "POST", on, body: new URLSearchParams({ password, next }).toString(),
  headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
});
const cookieOf = (r) => r.headers["set-cookie"][0].split(";")[0];
const api = (action, path, headers = {}) => owner(`/_box/${action}`, {
  method: "POST", body: JSON.stringify({ path }), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", ...headers },
});
const web = async (...args) => (await run(process.execPath, [join(here, "../web.mjs"), ...args], { env })).stdout.trim();
const webFails = (...args) => assert.rejects(web(...args), (e) => { assert.notEqual(e.code, 0); return true; });
const share = async (path) => new URL(await web("share", path)).pathname;
const publish = (...args) => run("bash", [join(skill, "scripts/publish.sh"), ...args], { env });

before(async () => {
  home = await mkdtemp(join(tmpdir(), "box-web-"));
  www = join(home, "www");
  await mkdir(join(home, "bin"), { recursive: true });
  await symlink(join(here, "../web.mjs"), join(home, "bin/web"));
  env = { ...process.env, HOME: home, WWW_DOMAIN: "box.example", PUBLISH_SKIP_CHECK: "1", PATH: `${join(home, "bin")}:${process.env.PATH}` };
  for (const name of ["WWW_ROOT", "REPORTS_HOME", "BOX_WEB_STATE", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) delete env[name];
  store = new Store(join(home, ".box-web"));

  await report("report/a", "Report A");
  await report("report/a-2", "Report A2");
  await put("report/a/sub/page.html", "subpage");
  await put("report/a/deep/index.html", "deep index");
  await put("report/a/.secret", "dot");
  await put("report/index.html", "the list");
  await put("files/one.txt", "one");
  await put("files/two #1.txt", "two");
  await put("app/index.html", "an app");
  await writeFile(join(home, "outside.txt"), "outside");
  await symlink(join(home, "outside.txt"), join(www, "files/out.txt"));
  await symlink("../a-2", join(www, "report/a/sibling"));

  filesPort = await freePort();
  caddy = spawn("caddy", ["run", "--config", join(here, "../Caddyfile"), "--adapter", "caddyfile"], { env: { ...env, WEB_FILES_PORT: filesPort }, stdio: "ignore" });
  for (let i = 0; ; i++) {
    try { await ask("/", { on: filesPort }); break; } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 100)); }
  }
  gateway = createGateway({ store, root: www, filesPort, domain: "box.example", now: () => Date.now() + clock });
  await new Promise((r) => gateway.listen(0, r));
  port = gateway.address().port;
});
after(async () => {
  gateway?.close();
  gateway?.closeAllConnections();
  caddy?.kill();
  await rm(home, { recursive: true, force: true });
});

// Answers the prompts of `web set-password` on a real terminal; resolves to what it showed.
function setPassword(...answers) {
  return new Promise((done, fail) => {
    const child = spawn("script", ["-qec", `'${process.execPath}' '${join(here, "../web.mjs")}' set-password`, "/dev/null"], { env });
    let shown = "", answered = 0;
    child.stdout.on("data", (d) => {
      shown += d;
      if (answered < answers.length && (shown.match(/(password|it): /g) || []).length > answered) child.stdin.write(answers[answered++] + "\r");
    });
    child.on("error", fail).on("close", (code) => done({ code, shown }));
  });
}

test("before a password is set nothing is served", async () => {
  const link = await share("report/a");
  for (const path of ["/", "/report/", "/report/a/", "/files/one.txt", "/nope", link]) {
    const page = await ask(path, { headers: PAGE });
    assert.equal(page.status, 503, path);
    assert.match(page.body, /web set-password/);
    const file = await ask(path);
    assert.equal(file.status, 401, path);
    assert.doesNotMatch(file.body, /Report A|one/);
  }
  assert.equal((await login("")).status, 401);
  await web("unshare", "report/a");
});

test("set-password asks twice, hides the input and works without a restart", async () => {
  await webFails("set-password", "on-the-command-line");
  await webFails("set-password"); // no terminal
  assert.notEqual((await setPassword(PASSWORD, "something else")).code, 0);
  assert.notEqual((await setPassword("short", "short")).code, 0);
  assert.equal((await store.read()).password, null);

  const { code, shown } = await setPassword(PASSWORD, PASSWORD);
  assert.equal(code, 0, shown);
  assert.doesNotMatch(shown, /horse/);
  assert.equal((await stat(join(home, ".box-web"))).mode & 0o777, 0o700);
  assert.equal((await stat(join(home, ".box-web/state.json"))).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(join(home, ".box-web/state.json"), "utf8"), /horse/);

  const r = await login(PASSWORD, { next: "/report/a/?x=1" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, "/report/a/?x=1");
  const set = r.headers["set-cookie"][0];
  for (const part of ["Path=/", "Max-Age=7776000", "HttpOnly", "Secure", "SameSite=Lax"]) assert.ok(set.includes(part), part);
  assert.doesNotMatch(set, /Domain/);
  cookie = cookieOf(r);
  assert.ok(!(await readFile(join(home, ".box-web/state.json"), "utf8")).includes(cookie.split("=")[1]));
});

test("logged out, every address gives the same refusal", async () => {
  const paths = ["/", "/report/", "/report/a/", "/report/a/index.html", "/files/one.txt", "/nope", "/files/", "/_box/shares", "/_box/zzz", "/%2e%2e/x", "/files/%zz"];
  const bodies = new Set();
  for (const path of paths) {
    const r = await ask(path, { headers: PAGE });
    assert.equal(r.status, 401, path);
    bodies.add(r.body.replace(/name="next" value="[^"]*"/, ""));
    const file = await ask(path, { headers: { accept: "text/html", "sec-fetch-dest": "image" } });
    assert.equal(file.status, 401);
    assert.equal(file.body, "Log in first.\n");
  }
  assert.equal(bodies.size, 1);
  for (const action of ["share", "unshare", "logout"]) assert.equal((await ask(`/_box/${action}`, { method: "POST" })).status, 401);
  assert.equal((await ask("/report/a/", { headers: { ...PAGE, cookie: `${COOKIE}=made-up` } })).status, 401);
});

test("the login page returns only to paths on this site", () => {
  const cases = {
    "/report/a/?x=1": "/report/a/?x=1", "//evil.example": "/", "/\\evil.example": "/", "/\t/evil.example": "/", "/.//evil.example": "/",
    "/x/..//evil.example": "/", "https://evil.example/": "/", "javascript:alert(1)": "/", "evil": "/", "": "/", "/_box/logout": "/",
  };
  for (const [next, want] of Object.entries(cases)) assert.equal(safeNext(next), want, JSON.stringify(next));
});

test("the owner sees the whole site, minus dotfiles and links that lead outside", async () => {
  assert.match((await owner("/report/a/")).body, /Report A/);
  assert.equal((await owner("/report/a")).headers.location, "/report/a/");
  assert.equal((await owner("/report/a/assets/a.css")).headers["content-type"].split(";")[0], "text/css");
  assert.equal((await owner("/files/two%20%231.txt")).body, "two");
  assert.equal((await owner("/app/")).body, "an app");
  assert.equal((await owner("/files/one.txt", { headers: { range: "bytes=1-2" } })).body, "ne");
  const { etag } = (await owner("/files/one.txt")).headers;
  assert.equal((await owner("/files/one.txt", { headers: { "if-none-match": etag } })).status, 304);
  assert.match((await owner("/files/")).body, /one\.txt/);
  assert.equal((await owner("//files//one.txt")).body, "one");
  for (const path of ["/report/a/.secret", "/report/a/%2esecret", "/files/out.txt", "/../outside.txt", "/%2e%2e/outside.txt", "/files/..%2f..%2foutside.txt", "/files/one.txt/", "/nope", "/files/%00"]) {
    const r = await owner(path);
    assert.equal(r.status, 404, path);
    assert.doesNotMatch(r.body, /outside|dot/);
  }
  assert.equal((await owner("/files/one.txt", { method: "DELETE", headers: { "sec-fetch-site": "same-origin" } })).status, 405);
});

test("the front page goes to the reports unless the owner has one", async () => {
  assert.equal((await owner("/")).headers.location, "/report/");
  await put("index.html", "<!-- generated by create-report: rebuilt on every publish -->");
  assert.equal((await owner("/")).headers.location, "/report/");
  await put("index.html", "my own page");
  assert.equal((await owner("/")).body, "my own page");
  await rm(join(www, "index.html"));
});

test("old report addresses redirect, behind the login", async () => {
  assert.equal((await owner("/a/assets/a.css?v=1")).headers.location, "/report/a/assets/a.css?v=1");
  assert.equal((await owner("/report-formats/longread/")).headers.location, "/report/report-formats/longread/");
  assert.equal((await ask("/a/", { headers: PAGE })).status, 401);
  assert.equal((await owner("/report/zzz/")).status, 404);
});

test("a share link opens that folder and nothing else", async () => {
  const link = await share("report/a");
  assert.match(link, /^\/s\/[\w-]{22,}\/$/);
  assert.equal(await share("/report/a/"), link, "sharing again while public keeps the link");
  assert.equal(await share(join(www, "report/a")), link);

  assert.match((await ask(link)).body, /Report A</);
  assert.equal((await ask(link + "assets/a.css")).body, "body{}");
  assert.equal((await ask(link + "sub/page.html")).body, "subpage");
  assert.equal((await ask(link.slice(0, -1))).headers.location, link);
  assert.equal((await ask(link + "deep")).headers.location, link + "deep/");
  assert.equal((await ask(link + "deep/")).body, "deep index");

  const missing = await ask("/s/unknown/");
  assert.equal(missing.status, 404);
  for (const rest of ["..", "../", "../a-2/", "../../index.html", "%2e%2e/a-2/", "..%2fa-2/", "%2e%2e%2fa-2%2findex.html", "%252e%252e/a-2/", "sibling/", "sibling/index.html",
    "sub/", "assets/", ".secret", "%2esecret", "nope", "sub/../../a-2/index.html", "..\\a-2\\index.html", "%5c..%5ca-2"]) {
    const r = await ask(link + rest);
    assert.equal(r.status, 404, rest);
    assert.equal(r.body, missing.body);
  }
  assert.equal((await ask(link.slice(0, -1) + "-2/")).status, 404);
  assert.equal((await ask("/report/a-2/", { headers: PAGE })).status, 401);
  assert.equal((await owner(link)).status, 200);
});

test("unsharing kills the link for good; sharing again makes a new one", async () => {
  const old = await share("report/a");
  await web("unshare", "report/a");
  const dead = await ask(old, { headers: { "if-none-match": "x" } });
  assert.deepEqual([dead.status, dead.body], [404, (await ask("/s/unknown/")).body]);
  assert.equal((await ask(old + "assets/a.css")).status, 404);
  assert.equal((await owner(old)).status, 404);
  const fresh = await share("report/a");
  assert.notEqual(fresh, old);
  assert.equal((await ask(old)).status, 404);
  assert.equal((await ask(fresh)).status, 200);
  await web("unshare", "report/a");
});

test("single files can be shared; the whole site, dotfiles and outside files can't", async () => {
  const link = await share("files/two #1.txt");
  const r = await ask(link);
  assert.equal(r.body, "two");
  assert.match(r.headers["content-disposition"], /^inline; filename\*=UTF-8''two%20%231\.txt$/);
  assert.equal((await ask(link + "one.txt")).status, 404);
  assert.equal((await ask(link + "../one.txt")).status, 404);
  await web("unshare", "files/two #1.txt");
  for (const path of ["/", ".", "report", "report/", "/report/", "report/index.html", "report/a/..", "report/a/.secret", "files/out.txt", "../outside.txt", "nope"]) await webFails("share", path);
  assert.equal((await store.read()).shares.length, 0);
});

test("a share does not follow a link put in its place", async () => {
  await put("swap/index.html", "original");
  const link = await share("swap");
  await rename(join(www, "swap"), join(www, "swap-old"));
  await symlink("report/a-2", join(www, "swap"));
  assert.equal((await ask(link)).status, 404);
  await rm(join(www, "swap"));
  await web("unshare", "swap");
  assert.equal(await web("list"), "");
});

test("the homepage API and the command change the same state", async () => {
  const made = await api("share", "report/a");
  assert.equal(made.status, 200);
  const [{ link }] = JSON.parse(made.body).shares;
  assert.equal(await web("list"), `report/a\t${link}`);
  assert.ok(link.startsWith("https://box.example/s/"));
  await web("share", "app");
  assert.deepEqual(JSON.parse((await owner("/_box/shares")).body).shares.map((s) => s.path), ["report/a", "app"]);
  await web("unshare", "app");
  assert.deepEqual(JSON.parse((await api("unshare", "report/a")).body).shares, []);
  assert.equal((await api("share", "report")).status, 400);
  assert.equal((await api("share", "../outside.txt")).status, 404);
  assert.equal((await api("share", 7)).status, 400);
  assert.equal((await owner("/_box/share")).status, 405);
});

test("changes have to come from this site", async () => {
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "", origin: "https://evil.example" }, { "sec-fetch-site": "" }]) {
    for (const action of ["share", "unshare", "logout"]) assert.equal((await api(action, "app", headers)).status, 403, JSON.stringify(headers));
  }
  assert.equal((await api("unshare", "app", { "sec-fetch-site": "", origin: `http://127.0.0.1:${port}` })).status, 200);
  assert.equal((await login(PASSWORD, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
});

test("the same share path works after the domain changes", async () => {
  const link = await share("report/a");
  const moved = createGateway({ store, root: www, filesPort, domain: "new.example" });
  await new Promise((r) => moved.listen(0, r));
  assert.equal((await ask(link, { on: moved.address().port })).status, 200);
  assert.doesNotMatch(await readFile(join(home, ".box-web/state.json"), "utf8"), /example/);
  env.WWW_DOMAIN = "new.example";
  assert.equal(await web("share", "report/a"), "https://new.example" + link);
  env.WWW_DOMAIN = "box.example";
  moved.close();
  await web("unshare", "report/a");
});

test("every response carries the privacy headers", async () => {
  const link = await share("report/a");
  const answers = [
    await ask("/", { headers: PAGE }), await ask("/x"), await ask(link), await ask(link + "assets/a.css"), await ask(link.slice(0, -1)), await ask("/s/unknown/"),
    await owner("/"), await owner("/report/a/"), await owner("/files/"), await owner("/nope"), await owner("/_box/shares"), await owner("/a/"),
    await login("wrong"), await api("share", "report"), await ask("/x", { method: "POST" }),
  ];
  for (const { status, headers } of answers) {
    assert.equal(headers["cache-control"], "private, no-cache", status);
    assert.equal(headers["x-robots-tag"], "noindex, nofollow, noarchive", status);
    assert.equal(headers["referrer-policy"], "no-referrer", status);
  }
  await web("unshare", "report/a");
});

test("sessions last 90 days from their last use", async () => {
  const mine = cookieOf(await login(PASSWORD));
  const visit = () => ask("/app/", { headers: { ...PAGE, cookie: mine } });
  assert.equal((await visit()).headers["set-cookie"], undefined);
  clock = 89 * DAY;
  assert.match((await visit()).headers["set-cookie"][0], /Max-Age=7776000/);
  clock = 178 * DAY;
  assert.equal((await visit()).status, 200);
  clock = 178 * DAY + 91 * DAY;
  assert.equal((await visit()).status, 401);
  clock = 0;
});

test("logging out ends that session only", async () => {
  const other = cookieOf(await login(PASSWORD));
  const headers = { ...PAGE, cookie: other, "sec-fetch-site": "same-origin" };
  assert.match((await ask("/_box/logout", { method: "POST", headers })).headers["set-cookie"][0], /Max-Age=0/);
  assert.equal((await ask("/app/", { headers })).status, 401);
  assert.equal((await owner("/app/")).status, 200);
});

test("wrong passwords are slowed per address while sessions keep working", async () => {
  const from = (ip, password = "wrong") => login(password, { headers: { "cf-connecting-ip": ip } });
  const burst = await Promise.all(Array.from({ length: 8 }, () => from("203.0.113.5")));
  assert.deepEqual(burst.map((r) => r.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429]);
  const blocked = await from("203.0.113.5", PASSWORD);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers["retry-after"]) > 0);
  assert.equal((await owner("/app/")).status, 200);
  assert.equal((await from("203.0.113.6", PASSWORD)).status, 303);
  clock = 2 * 60 * 1000;
  assert.equal((await from("203.0.113.5", PASSWORD)).status, 303);
  clock = 0;
});

test("the overall limit stops guesses spread over many addresses", () => {
  let now = 0;
  const limiter = new AttemptLimiter(() => now);
  const passed = Array.from({ length: 100 }, (_, i) => limiter.take(`10.0.0.${i}`)).filter((a) => !a.wait).length;
  assert.equal(passed, 30);
  now += 10 * 1000;
  assert.equal(limiter.take("10.1.0.1").wait, 0);
  assert.equal(addressKey("2001:db8::1"), addressKey("2001:db8:0:0:ffff::9"));
  assert.notEqual(addressKey("2001:db8::1"), addressKey("2001:db8:0:1::1"));
  assert.equal(addressKey("::ffff:10.0.0.1"), "10.0.0.1");
});

test("changing the password logs out every browser and keeps shares", async () => {
  const link = await share("app");
  await store.setPassword(PASSWORD + "!");
  assert.equal((await owner("/app/")).status, 401);
  assert.equal((await login(PASSWORD)).status, 401);
  cookie = cookieOf(await login(PASSWORD + "!"));
  assert.equal((await owner("/app/")).status, 200);
  assert.equal((await ask(link)).status, 200);
  await web("unshare", "app");
});

test("writers do not lose each other's changes", async () => {
  const names = Array.from({ length: 12 }, (_, i) => `files/n${i}.txt`);
  await Promise.all(names.map((n) => put(n, n)));
  await Promise.all(names.map((n, i) => (i % 2 ? web("share", n) : store.share(n))));
  assert.equal((await store.read()).shares.length, names.length);
  await store.unshare(...names);
  await Promise.all(names.map((n) => rm(join(www, n))));
});

test("deleting something ends its share, a short absence does not", async () => {
  await put("gone/index.html", "x");
  const link = await share("gone");
  await rename(join(www, "gone"), join(www, "elsewhere"));
  await gateway.prune();
  await rename(join(www, "elsewhere"), join(www, "gone"));
  await gateway.prune();
  assert.equal((await ask(link)).status, 200);
  await rm(join(www, "gone"), { recursive: true });
  await gateway.prune();
  await gateway.prune();
  await put("gone/index.html", "new");
  assert.equal((await ask(link)).status, 404);
});

test("it fails closed", async () => {
  const link = await share("report/a");
  const file = join(home, ".box-web/state.json");
  await cp(file, file + ".keep");
  for (const bad of ["{\"password\": \"tok", "null", "[]", "{}"]) {
    await writeFile(file, bad);
    for (const path of ["/report/a/", link, "/_box/shares"]) assert.equal((await owner(path)).status, 503, bad);
    await assert.rejects(web("share", "app"), (e) => { assert.doesNotMatch(e.stderr, /tok/); return true; });
    assert.equal(await readFile(file, "utf8"), bad, "a damaged state is not overwritten");
  }
  await rm(file);
  assert.equal((await owner("/report/a/")).status, 503);
  assert.equal((await ask(link)).status, 401);
  await rename(file + ".keep", file);

  const noFiles = createGateway({ store, root: www, filesPort: await freePort() });
  await new Promise((r) => noFiles.listen(0, r));
  assert.equal((await ask(link, { on: noFiles.address().port })).status, 502);
  noFiles.close();
  await web("unshare", "report/a");
});

// ---- create-report ----
const slug = "2026-01-02-topic";
async function draft(text = "first") {
  const ws = join(home, "reports", slug);
  await mkdir(join(ws, "site"), { recursive: true });
  await writeFile(join(ws, "prompt.md"), "the request");
  await writeFile(join(ws, "site/index.html"), `<div class="tldr">${text}</div>`);
  await writeFile(join(ws, "site/report.json"), JSON.stringify({ title: "Topic <b>", date: "2026-01-02", tldr: "t", model: "m" }));
}

test("old reports move once, and never over something else", async () => {
  await report("2026-01-01-old");
  await report("2026-01-01-clash", "at the top");
  await report("report/2026-01-01-clash", "already there");
  await put("previews/x.html", "not a report");
  await put("index.html", "<!-- generated by create-report: old list -->");
  await put("report-formats/.version", "old gallery");
  await rm(join(www, "report/index.html"));

  const snapshot = async () => (await run("find", [www, "-printf", "%P %s\n"])).stdout.split("\n").sort().filter((l) => !l.startsWith("report/report-formats")).join("\n");
  await publish("--index");
  assert.ok(existsSync(join(www, "report/2026-01-01-old/report.json")));
  assert.ok(!existsSync(join(www, "2026-01-01-old")));
  assert.match(await readFile(join(www, "report/2026-01-01-clash/index.html"), "utf8"), /already there/);
  assert.match(await readFile(join(www, "2026-01-01-clash/index.html"), "utf8"), /at the top/);
  assert.ok(existsSync(join(www, "previews/x.html")));
  assert.ok(!existsSync(join(www, "index.html")));
  assert.ok(!existsSync(join(www, "report-formats")));
  assert.ok(existsSync(join(www, "report/report-formats/index.html")));
  const first = await snapshot();
  await publish("--index");
  assert.equal(await snapshot(), first);

  assert.equal((await owner("/2026-01-01-old/")).headers.location, "/report/2026-01-01-old/");
  const list = (await owner("/report/")).body;
  assert.match(list, /data-path="report\/2026-01-01-old"/);
  assert.match(list, /data-path="previews"><a href="\.\.\/previews\/"/);
  assert.doesNotMatch(list, /\{\{/);
});

test("reports publish as private, and republishing keeps a share link", async () => {
  await draft();
  const { stdout } = await publish(slug);
  assert.match(stdout, new RegExp(`https://box.example/report/${slug}/`));
  assert.match(stdout, /^private:/m);
  assert.equal(await web("list"), "");
  assert.match((await owner("/report/")).body, /Topic &lt;b&gt;/);

  const link = await share(`report/${slug}`);
  await draft("second");
  assert.match((await publish(slug)).stdout, new RegExp(`^public: https://box.example${link}$`, "m"));
  assert.match((await ask(link)).body, /second/);
});

test("removing a report ends its share, even if it comes back", async () => {
  const link = await share(`report/${slug}`);
  await publish("--remove", slug);
  assert.equal((await ask(link)).status, 404);
  assert.ok(!(await owner("/report/")).body.includes(slug));
  await publish(slug);
  assert.equal(await web("list"), "");

  // Deleted by hand and published again before anything noticed.
  const second = await share(`report/${slug}`);
  await rm(join(www, "report", slug), { recursive: true });
  assert.match((await publish(slug)).stdout, /^private:/m);
  assert.equal((await ask(second)).status, 404);
});

test("the tunnel log hides share tokens", async () => {
  const bin = join(home, "bin/cloudflared");
  await writeFile(bin, "#!/bin/sh\necho 'ERR dest=https://box.example/s/abc_DEF-123/x.css type=http' >&2\nexit 3\n", { mode: 0o755 });
  const source = await readFile(join(here, "../../box-supervisor.sh"), "utf8");
  const fn = source.match(/^run_tunnel\(\) \([\s\S]*?^\)$/m)[0];
  await assert.rejects(run("bash", ["-c", `${fn}\nrun_tunnel`], { env }), (e) => {
    assert.equal(e.code, 3);
    assert.equal(e.stdout, "ERR dest=https://box.example/s/[hidden]/x.css type=http\n");
    return true;
  });
});
