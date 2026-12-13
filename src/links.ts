import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { die, usageError } from "./errors.js";
import { git } from "./git.js";
import type { Session } from "./io.js";
import { expandPath, isSymlink, lexists, normPath } from "./paths.js";

// Add "/<name>" to the .gitignore next to <path>, if that directory is inside
// a git work tree and the path is not ignored already.
export function gitignoreAdd(path: string, session: Session): void {
  const dir = dirname(path);
  const name = basename(path);

  const inside = git(["-C", dir, "rev-parse", "--is-inside-work-tree"], session);
  if (inside.stdout.trim() !== "true") {
    session.reporter.debug(`${dir} is not in a git work tree; not touching .gitignore`);
    return;
  }

  const file = `${dir}/.gitignore`;
  if (existsSync(file)) {
    const lines = readFileSync(file, "utf8").split("\n");
    const candidates = [name, `${name}/`, `/${name}`, `/${name}/`];
    if (candidates.some((candidate) => lines.includes(candidate))) {
      session.reporter.debug(`${name} already listed in ${file}`);
      return;
    }
  }

  const ignored = git(["-C", dir, "check-ignore", "-q", "--", name], session);
  if (ignored.status === 0) {
    session.reporter.debug(`${path} is already ignored`);
    return;
  }

  let prefix = "";
  if (existsSync(file) && statSync(file).size > 0) {
    const content = readFileSync(file, "utf8");
    if (!content.endsWith("\n")) prefix = "\n";
  }
  appendFileSync(file, `${prefix}/${name}\n`);
  session.reporter.log(`Added /${name} to ${file}`);
}

export function checkSymlinkTokens(tokens: string[]): void {
  const seen: string[] = [];
  for (const raw of tokens) {
    if (raw === "") continue;
    if (raw === ":auto" || raw === ":global") {
      usageError(`'${raw}' is no longer a valid symlink path; pass an explicit path`);
    }
    const normalized = normPath(raw);
    if (seen.includes(normalized)) usageError(`duplicate symlink path '${normalized}'`);
    seen.push(normalized);
  }
}

export function makeLink(link: string, target: string, session: Session): void {
  if (isSymlink(link)) {
    if (readlinkSync(link) === target) {
      session.reporter.log(`Up to date: ${link} -> ${target}`);
      gitignoreAdd(link, session);
      return;
    }
    unlinkSync(link);
  } else if (lexists(link)) {
    if (!session.force) {
      die(`'${link}' already exists and is not a symlink; move it away or re-run with --force`);
    }
    session.reporter.warn(`replacing existing '${link}' (--force)`);
    rmSync(link, { recursive: true, force: true });
  }

  try {
    mkdirSync(dirname(link), { recursive: true });
  } catch {
    die(`cannot create the directory for ${link}`);
  }
  try {
    symlinkSync(target, link);
  } catch {
    die(`cannot create symlink ${link}`);
  }
  session.reporter.log(`Linked ${link} -> ${target}`);
  gitignoreAdd(link, session);
}

// Resolve symlink paths relative to <baseDir> instead of the process cwd.
export function resolveLinks(tokens: string[], session: Session, baseDir: string): string[] {
  return tokens
    .filter((token) => token !== "")
    .map((token) => normPath(expandPath(token, session.env)))
    .map((path) => (isAbsolute(path) ? path : resolve(baseDir, path)));
}
