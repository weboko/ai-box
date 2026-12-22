// The box's web server: the owner's login, share links and the share API in front of a
// Caddy that only serves files (see Caddyfile). Nothing is served unless a session or a
// live share allows it.
//
// Never log a request's URL or headers: they carry share tokens and session IDs.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream";
import { checkPassword, findSession, findShare, publicUrl, SESSION_MS } from "./state.mjs";
import { isInside, isWholeSite, parseUrlPath, resolveIn, urlPath } from "./paths.mjs";
import { errorPage, lockedPage, loginPage } from "./pages.mjs";
import { AttemptLimiter } from "./limiter.mjs";

// __Host- makes browsers insist on Secure, Path=/ and no Domain: this host only.
export const COOKIE = "__Host-box";
const RENEW_MS = 3600 * 1000;
const PRUNE_MS = 60 * 1000;

const BASE_HEADERS = {
  "Cache-Control": "private, no-cache",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

const log = (what, e) => console.error(`gateway: ${what}${e ? `: ${e.code || e.message}` : ""}`);

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": Buffer.byteLength(body), ...headers });
  res.end(res.req.method === "HEAD" ? undefined : body);
}
const sendPage = (res, status, html, headers = {}) =>
  send(res, status, html, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP, ...headers });
const sendJson = (res, status, data) => send(res, status, JSON.stringify(data), { "Content-Type": "application/json" });
const redirect = (res, to, status = 302, headers = {}) => send(res, status, "", { Location: to, ...headers });
// The same answer for every missing thing, so it says nothing about why.
const notFound = (res) => sendPage(res, 404, errorPage("Not found", "There is nothing at this address."));

function wantsPage(req) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const dest = req.headers["sec-fetch-dest"];
  if (dest) return ["document", "iframe", "frame"].includes(dest);
  return (req.headers.accept || "").includes("text/html");
}

// Whether a POST came from this site. Browsers send "Origin: null" for plain form posts
// under Referrer-Policy: no-referrer, so Sec-Fetch-Site decides when there is one.
function fromThisSite(req) {
  const site = req.headers["sec-fetch-site"];
  if (site) return site === "same-origin";
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}

function sessionCookie(req) {
  for (const part of (req.headers.cookie || "").split(";")) {
    const at = part.indexOf("=");
    if (part.slice(0, at).trim() === COOKIE) return part.slice(at + 1).trim();
  }
  return "";
}
const setCookie = (id, maxAge = SESSION_MS / 1000) => ({
  "Set-Cookie": `${COOKIE}=${id}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`,
});

// Where to go after login: a path on this site, or "/".
export function safeNext(next) {
  try {
    const url = new URL(next, "http://site.invalid");
    // "/.//evil.com" parses to the path "//evil.com", which a browser reads as a host.
    if (!next.startsWith("/") || url.origin !== "http://site.invalid" || url.pathname.startsWith("//")) return "/";
    return url.pathname.startsWith("/_box/") ? "/" : url.pathname + url.search;
  } catch {
    return "/";
  }
}

async function readBody(req, limit = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// options: store, root (the web root), filesPort (Caddy), domain (WWW_DOMAIN), now
export function createGateway({ store, root, filesPort, domain, now = Date.now }) {
  const limiter = new AttemptLimiter(now);
  const agent = new http.Agent({ keepAlive: true });

  // Streams one canonical path from Caddy.
  function serveFile(req, res, path, { dir = false, query = "", headers = {} } = {}) {
    const ask = {};
    for (const h of ["accept", "range", "if-range", "if-none-match", "if-modified-since"]) {
      if (req.headers[h]) ask[h] = req.headers[h];
    }
    const target = (path ? urlPath(path.split("/")) : "") + (dir ? "/" : "") + query;
    const upstream = http.request({ host: "127.0.0.1", port: filesPort, agent, method: req.method, path: target, headers: ask });
    upstream.on("response", (file) => {
      if (![200, 206, 304, 416].includes(file.statusCode)) {
        file.resume();
        if (file.statusCode === 404) return notFound(res);
        log(`file server answered ${file.statusCode}`);
        return sendPage(res, 502, errorPage("Unavailable", "The file server gave an unexpected answer."));
      }
      const out = { ...headers };
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
        if (file.headers[h]) out[h] = file.headers[h];
      }
      res.writeHead(file.statusCode, out);
      pipeline(file, res, () => {});
    });
    upstream.on("error", (e) => {
      if (res.headersSent) return res.destroy();
      if (res.destroyed) return;
      log("file server is not answering", e);
      sendPage(res, 502, errorPage("Unavailable", "The file server is not running. Try again in a few seconds."));
    });
    res.on("close", () => { if (!res.writableFinished) upstream.destroy(); });
    upstream.end();
  }

  // Serves segments under a URL prefix. Every canonical path has to pass `allow`, index
  // pages included, since those can be symlinks too.
  async function serveTree(req, res, { prefix, segments, base = [], slash, query, allow, listings }) {
    const found = await resolveIn(root, [...base, ...segments]);
    if (!found || !allow(found.path)) return false;
    if (!found.dir) {
      if (slash) return false;
      serveFile(req, res, found.path);
      return true;
    }
    if (!slash) {
      redirect(res, prefix + urlPath(segments) + "/" + query);
      return true;
    }
    const index = await resolveIn(root, [...base, ...segments, "index.html"]);
    if (index && !index.dir && allow(index.path)) serveFile(req, res, index.path);
    else if (listings) serveFile(req, res, found.path, { dir: true, query });
    else return false;
    return true;
  }

  // /s/<token>/…: open to anyone, but only the shared file or folder.
  async function serveShare(req, res, state, rest, slash, query) {
    const [token, ...segments] = rest;
    const share = token && findShare(state, token);
    if (!share || (req.method !== "GET" && req.method !== "HEAD")) return notFound(res);
    const base = share.path.split("/");
    const target = await resolveIn(root, base);
    // A share means the path it was made for: not something a symlink there now points to.
    if (!target || target.path !== share.path || isWholeSite(target.path)) return notFound(res);
    const prefix = `/s/${token}`;
    if (segments.length === 0 && !slash) return redirect(res, `${prefix}/${query}`);
    if (!target.dir) {
      if (segments.length) return notFound(res);
      const name = encodeURIComponent(base.at(-1)).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16));
      return serveFile(req, res, target.path, { headers: { "Content-Disposition": `inline; filename*=UTF-8''${name}` } });
    }
    const served = await serveTree(req, res, {
      prefix, base, segments, slash, query, listings: false, allow: (path) => isInside(path, share.path),
    });
    if (!served) notFound(res);
  }

  // The owner's own front page, if there is one; the list older versions of create-report
  // generated there is not.
  async function hasOwnFrontPage() {
    const index = await resolveIn(root, ["index.html"]);
    if (!index || index.dir) return false;
    return !(await readFile(join(root, "index.html"), "utf8")).includes("generated by create-report");
  }

  async function serveSite(req, res, { segments, slash, query }) {
    if (segments.length === 0 && !(await hasOwnFrontPage())) return redirect(res, "/report/");
    if (await serveTree(req, res, { prefix: "", segments, slash, query, allow: () => true, listings: true })) return;
    // Reports used to live at the top level.
    const [name] = segments;
    if (name && name !== "report" && (name === "report-formats" || await resolveIn(root, ["report", name, "report.json"]))) {
      return redirect(res, "/report" + urlPath(segments) + (slash ? "/" : "") + query);
    }
    notFound(res);
  }

  const listShares = (state) => state.shares.map(({ path, token }) => {
    const link = `/s/${token}/`;
    return { path, link: publicUrl(domain, link) || link };
  });

  async function shareApi(req, res, action) {
    if (action === "shares" && req.method === "GET") return sendJson(res, 200, { shares: listShares(await store.read()) });
    if (!["share", "unshare"].includes(action)) return notFound(res);
    if (req.method !== "POST") return send(res, 405, "Use POST.\n", { Allow: "POST" });
    let path;
    try { path = JSON.parse(await readBody(req)).path; } catch (e) { if (e.status) throw e; }
    if (typeof path !== "string") return sendJson(res, 400, { error: "Send {\"path\": …}." });
    if (action === "share") {
      const target = await resolveIn(root, path.split("/").filter(Boolean));
      if (!target) return sendJson(res, 404, { error: "It no longer exists." });
      if (isWholeSite(target.path)) return sendJson(res, 400, { error: "The whole site can't be shared." });
      await store.share(target.path);
    } else {
      await store.unshare(path);
    }
    sendJson(res, 200, { shares: listShares(await store.read()) });
  }

  // Checks run one at a time: each needs 32 MB, and a queue keeps a flood of guesses from
  // starving the requests of whoever is already logged in.
  let checking = Promise.resolve();
  const checkInTurn = (password, stored) => (checking = checking.catch(() => {}).then(() => checkPassword(password, stored)));

  async function login(req, res, state) {
    const site = req.headers["sec-fetch-site"];
    if (site && !["same-origin", "none"].includes(site)) return send(res, 403, "Log in from this site.\n");
    const form = new URLSearchParams(await readBody(req));
    const next = safeNext(form.get("next") || "/");
    // Behind the tunnel every connection comes from localhost.
    const address = req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "";
    const attempt = limiter.take(address);
    if (attempt.wait) {
      return sendPage(res, 429, loginPage(next, `Too many attempts. Try again in ${attempt.wait} seconds.`), { "Retry-After": attempt.wait });
    }
    const id = await checkInTurn(form.get("password") || "", state.password) && await store.addSession(state.password, now());
    if (!id) return sendPage(res, 401, loginPage(next, "Wrong password."));
    limiter.succeed(address);
    redirect(res, next, 303, setCookie(id));
  }

  async function handle(req, res) {
    let state;
    try {
      state = await store.read();
    } catch (e) {
      log(e.message);
      return sendPage(res, 503, errorPage("Unavailable", "The site's settings can't be read, so nothing is served."));
    }
    const page = wantsPage(req);
    if (!state.password) return page ? sendPage(res, 503, lockedPage) : send(res, 401, "This site is locked: no password is set.\n");

    const at = req.url.indexOf("?");
    const pathname = at < 0 ? req.url : req.url.slice(0, at);
    const query = at < 0 ? "" : req.url.slice(at);
    const parsed = parseUrlPath(pathname);

    // The first raw segment decides, so "/s/x/../../report" is a bad share link and never
    // turns into another page.
    if (pathname === "/s" || pathname.startsWith("/s/")) {
      return parsed ? serveShare(req, res, state, parsed.segments.slice(1), parsed.slash, query) : notFound(res);
    }

    if (pathname === "/_box/login" && req.method === "POST") return login(req, res, state);

    const id = sessionCookie(req);
    const session = findSession(state, id, now());
    if (!session) {
      return page ? sendPage(res, 401, loginPage(safeNext(req.url))) : send(res, 401, "Log in first.\n");
    }
    if (now() - session.seen > RENEW_MS) {
      try {
        if (await store.renewSession(session.id, now()) !== false) res.setHeader("Set-Cookie", setCookie(id)["Set-Cookie"]);
      } catch (e) {
        log("could not renew a session", e);
      }
    }

    if (req.method === "POST" && !fromThisSite(req)) return send(res, 403, "This request did not come from this site.\n");
    if (pathname === "/_box/login") return redirect(res, "/");
    if (pathname === "/_box/logout" && req.method === "POST") {
      await store.endSession(session.id);
      return redirect(res, "/", 303, setCookie("", 0));
    }
    if (pathname.startsWith("/_box/")) return shareApi(req, res, pathname.slice("/_box/".length));

    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Only GET works here.\n", { Allow: "GET, HEAD" });
    if (!parsed) return notFound(res);
    return serveSite(req, res, { ...parsed, query });
  }

  const server = http.createServer((req, res) => {
    for (const [name, value] of Object.entries(BASE_HEADERS)) res.setHeader(name, value);
    handle(req, res).catch((e) => {
      if (!e.status) log("request failed", e);
      if (res.headersSent) return res.destroy();
      send(res, e.status || 500, e.status ? "The request is too large.\n" : "Something went wrong.\n", { Connection: "close" });
    });
  });

  // Deleting a file or report ends its share, so a new one in its place starts private. A
  // path has to be missing twice in a row: publishing swaps the folder for a moment.
  let missing = new Set();
  server.prune = async () => {
    if (!(await resolveIn(root, []))) return;
    const gone = [];
    for (const { path } of (await store.read()).shares) {
      if (!(await resolveIn(root, path.split("/")))) gone.push(path);
    }
    const twice = gone.filter((path) => missing.has(path));
    missing = new Set(gone);
    if (twice.length) await store.unshare(...twice);
  };
  const timer = setInterval(() => server.prune().catch((e) => log("could not tidy shares", e)), PRUNE_MS);
  timer.unref();
  server.on("close", () => { clearInterval(timer); agent.destroy(); });
  return server;
}
