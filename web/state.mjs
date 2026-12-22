// The website's private state: the owner's password hash, sessions and shares, in one JSON
// file outside ~/www. The gateway and the `web` command both read it fresh every time, so
// a change made by one is seen by the other at once.
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

export const SESSION_MS = 90 * 24 * 3600 * 1000;
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

const EMPTY = { password: null, sessions: [], shares: [] };

export const newToken = () => randomBytes(24).toString("base64url");
export const sha256 = (s) => createHash("sha256").update(s).digest("hex");
export const sameSecret = (a, b) => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));

const derive = (password, salt, { N, r, p }) =>
  promisify(scrypt)(password.normalize("NFC"), Buffer.from(salt, "base64"), 32, { N, r, p, maxmem: SCRYPT.maxmem });

export async function hashPassword(password) {
  const { N, r, p } = SCRYPT;
  const salt = randomBytes(16).toString("base64");
  const hash = await derive(password, salt, SCRYPT);
  return { N, r, p, salt, hash: hash.toString("base64") };
}

export async function checkPassword(password, stored) {
  const want = Buffer.from(stored.hash, "base64");
  const got = await derive(password, stored.salt, stored);
  return got.length === want.length && timingSafeEqual(got, want);
}

const isString = (v) => typeof v === "string" && v.length > 0;

function valid(s) {
  return s !== null && typeof s === "object"
    && (s.password === null || (typeof s.password === "object" && isString(s.password.hash) && isString(s.password.salt)))
    && Array.isArray(s.sessions) && s.sessions.every((x) => isString(x?.id) && Number.isFinite(x.seen))
    && Array.isArray(s.shares) && s.shares.every((x) => isString(x?.path) && isString(x.token));
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = join(dir, "state.json");
  }

  // Throws when the state exists but can't be trusted; callers then serve nothing. The
  // messages never quote the file, because JSON.parse errors would.
  async read() {
    let text;
    try {
      text = await readFile(this.file, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return structuredClone(EMPTY);
      throw new Error(`cannot read ${this.file} (${e.code})`);
    }
    let state;
    try { state = JSON.parse(text); } catch { state = null; }
    if (!valid(state)) throw new Error(`${this.file} is damaged; move it aside and run: web set-password`);
    return state;
  }

  // Runs change(state) under the lock, saves the result atomically and returns what
  // change returned. If change returns false, nothing is written.
  async update(change) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    const lock = await open(join(this.dir, "lock"), "a", 0o600);
    try {
      // flock locks the open file, which this process shares with the child, so the lock
      // outlives the child and the kernel drops it when we close the file or die.
      const code = await new Promise((resolve, reject) => {
        spawn("flock", ["-w", "10", "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd] })
          .on("error", reject).on("close", resolve);
      });
      if (code !== 0) throw new Error("the website state is locked by another process");
      const state = await this.read();
      const result = change(state);
      if (result !== false) await this.#save(state);
      return result;
    } finally {
      await lock.close();
    }
  }

  async #save(state) {
    const tmp = `${this.file}.tmp`; // only the lock holder writes it
    await rm(tmp, { force: true });
    const f = await open(tmp, "wx", 0o600);
    try {
      await f.writeFile(JSON.stringify(state, null, 2) + "\n");
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(tmp, this.file);
  }

  // ---- owner ----
  async setPassword(password) {
    const hash = await hashPassword(password);
    await this.update((s) => { s.password = hash; s.sessions = []; });
  }

  // Returns a new session ID, or null if the password changed since `password` was checked.
  async addSession(password, now) {
    const id = newToken();
    const ok = await this.update((s) => {
      if (s.password?.hash !== password.hash) return false;
      s.sessions = s.sessions.filter((x) => now - x.seen < SESSION_MS);
      s.sessions.push({ id: sha256(id), seen: now });
    });
    return ok === false ? null : id;
  }

  renewSession(hash, now) {
    return this.update((s) => {
      const session = s.sessions.find((x) => x.id === hash);
      if (!session) return false;
      session.seen = now;
    });
  }

  endSession(hash) {
    return this.update((s) => { s.sessions = s.sessions.filter((x) => x.id !== hash); });
  }

  // ---- shares ----
  share(path) {
    let token;
    return this.update((s) => {
      token = s.shares.find((x) => x.path === path)?.token;
      if (token) return false;
      token = newToken();
      s.shares.push({ path, token });
    }).then(() => token);
  }

  // Resolves to true if any of the paths was shared.
  async unshare(...paths) {
    const changed = await this.update((s) => {
      const kept = s.shares.filter((x) => !paths.includes(x.path));
      if (kept.length === s.shares.length) return false;
      s.shares = kept;
    });
    return changed !== false;
  }
}

export function findSession(state, id, now) {
  if (!id) return undefined;
  const hash = sha256(id);
  return state.sessions.find((x) => sameSecret(x.id, hash) && now - x.seen < SESSION_MS);
}

export const findShare = (state, token) => state.shares.find((x) => sameSecret(x.token, token));

// The public address of a path on the site, or null when WWW_DOMAIN is not set.
export function publicUrl(domain, path) {
  const host = (domain || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return host ? `https://${host}${path}` : null;
}
