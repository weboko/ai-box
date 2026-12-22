#!/usr/bin/env node
// `web`: the owner's password and share links, for people and agents. `web serve` is the
// web server itself, run by box-supervisor.sh.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Store, publicUrl } from "./state.mjs";
import { isInside, isWholeSite, resolveIn } from "./paths.mjs";

const USAGE = `usage:
  web set-password      set the password of the website (asks for it)
  web share <path>      make a file or folder public and print its link
  web unshare <path>    make it private; its link stops working at once
  web list              list everything shared, with links

<path> is relative to ~/www, for example report/2026-12-23-topic
`;
const MIN_LENGTH = 8;

const env = process.env;
const root = env.WWW_ROOT || join(homedir(), "www");
const port = env.WEB_PORT || 8080;
const store = new Store(env.BOX_WEB_STATE || join(homedir(), ".box-web"));

const note = (text) => console.error(`web: ${text}`);
const fail = (text) => { note(text); process.exit(1); };
const linkOf = (token) => publicUrl(env.WWW_DOMAIN, `/s/${token}/`) || `http://localhost:${port}/s/${token}/`;
function noteDomain() {
  if (!publicUrl(env.WWW_DOMAIN, "/")) note("WWW_DOMAIN is not set, so links use the in-box address; set it in .env");
}

// "report/x", "/report/x/" and "/ai-box/www/report/x" all name the same thing.
function segmentsOf(path) {
  let rel = path;
  for (const base of new Set([resolve(root), realRoot()])) {
    if (isAbsolute(path) && (path === base || path.startsWith(base + "/"))) rel = path.slice(base.length);
  }
  rel = relative("/", resolve("/", "./" + rel)); // drops "." and "..", never leaves the root
  return rel ? rel.split("/") : [];
}
function realRoot() {
  try { return realpathSync(root); } catch { return resolve(root); }
}

// Reads lines from the terminal without showing them.
async function askHidden(...prompts) {
  const stty = (arg) => execFileSync("stty", [arg], { stdio: "inherit" });
  const restore = () => { try { stty("echo"); } catch { /* the terminal is gone */ } };
  process.on("exit", restore);
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(signal, () => process.exit(code));
  stty("-echo");
  const input = createInterface({ input: process.stdin, terminal: false });
  const lines = input[Symbol.asyncIterator]();
  const answers = [];
  for (const prompt of prompts) {
    process.stderr.write(prompt);
    const { value, done } = await lines.next();
    process.stderr.write("\n");
    if (done) fail("cancelled; nothing was changed");
    answers.push(value);
  }
  input.close();
  return answers;
}

const commands = {
  async "set-password"(...args) {
    if (args.length) fail("the password is not taken as an argument; run: web set-password");
    if (!process.stdin.isTTY) fail("set-password needs a terminal to ask for the password");
    await store.read(); // a damaged state should fail before the questions, not after
    const [first, second] = await askHidden("New password: ", "Repeat it: ");
    if (first !== second) fail("the passwords don't match; nothing was changed");
    if (first.length < MIN_LENGTH) fail(`use at least ${MIN_LENGTH} characters; nothing was changed`);
    await store.setPassword(first);
    note("password set; every browser has to log in again");
    process.exit(0); // the open terminal would keep us running
  },

  async share(path, ...rest) {
    if (!path || rest.length) usage();
    const target = await resolveIn(root, segmentsOf(path));
    if (!target) fail(`${path}: no such file or folder in ${root} (dotfiles and links that lead outside it can't be shared)`);
    if (isWholeSite(target.path)) fail("the whole site or the whole list of reports can't be shared; share one item");
    const token = await store.share(target.path);
    if (target.dir && !(await resolveIn(root, [...target.path.split("/"), "index.html"]))) {
      note(`${target.path}/ has no index.html, so its link opens nothing by itself; add a file name to it`);
    }
    if (!(await store.read()).password) note("no password is set yet, so the site is locked, links included; run: web set-password");
    noteDomain();
    console.log(linkOf(token));
  },

  async unshare(path, ...rest) {
    if (!path || rest.length) usage();
    // The path as given still finds the share of something already deleted.
    const given = segmentsOf(path).join("/");
    const found = (await resolveIn(root, segmentsOf(path)))?.path ?? given;
    const changed = await store.unshare(given, found);
    console.log(`${found}: ${changed ? "now private" : "was not shared"}`);
    for (const share of (await store.read()).shares) {
      if (isInside(found, share.path)) note(`it is still public as part of ${share.path}, which is shared`);
    }
  },

  async list(...args) {
    if (args.length) usage();
    const { shares } = await store.read();
    if (!shares.length) return note("nothing is shared");
    noteDomain();
    for (const { path, token } of shares.sort((a, b) => a.path.localeCompare(b.path))) console.log(`${path}\t${linkOf(token)}`);
  },

  async serve() {
    const { createGateway } = await import("./gateway.mjs");
    const server = createGateway({ store, root, filesPort: env.WEB_FILES_PORT || 18080, domain: env.WWW_DOMAIN });
    server.on("error", (e) => fail(`cannot listen on port ${port} (${e.code})`));
    server.listen(port, () => note(`listening on port ${port}`));
    for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
  },
};

function usage() {
  process.stderr.write(USAGE);
  process.exit(2);
}

const [name, ...args] = process.argv.slice(2);
if (["help", "--help", "-h"].includes(name)) process.stdout.write(USAGE);
else if (!name || !Object.hasOwn(commands, name)) usage();
else await commands[name](...args).catch((e) => fail(e.message));
