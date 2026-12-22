// Maps paths to files under the web root. Access is always decided on the canonical path:
// decoded, without "..", and with symlinks resolved.
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

// "/a%20b//c/" -> { segments: ["a b", "c"], slash: true }, or null for a path no file on
// this site can have: bad encoding, encoded slashes, "." and "..", and dotfiles.
export function parseUrlPath(pathname) {
  if (!pathname.startsWith("/")) return null;
  let segments;
  try {
    segments = pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
  return segments.every(allowed) ? { segments, slash: pathname.endsWith("/") } : null;
}

const allowed = (segment) => !segment.startsWith(".") && !/[/\\\0]/.test(segment);

export const urlPath = (segments) => "/" + segments.map(encodeURIComponent).join("/");

// The canonical file or folder for path segments under root: { path, dir }, with `path`
// relative to root ("" for root itself). Null when it is missing, a dotfile, not a regular
// file or folder, or when a symlink leads outside root.
export async function resolveIn(root, segments) {
  try {
    const base = await realpath(root);
    const real = await realpath(join(base, ...segments));
    const rel = relative(base, real);
    if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
    if (rel && !rel.split(sep).every(allowed)) return null;
    const info = await stat(real);
    if (!info.isDirectory() && !info.isFile()) return null;
    return { path: rel, dir: info.isDirectory() };
  } catch (e) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EACCES"].includes(e.code)) return null;
    throw e;
  }
}

export const isInside = (path, folder) => path === folder || path.startsWith(folder + "/");

// Sharing these would open the list of everything.
export const isWholeSite = (path) => ["", "report", "report/index.html"].includes(path);
