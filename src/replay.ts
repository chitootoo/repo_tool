import { type Dirent, existsSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { die, RepoError, usageError } from "./errors.js";
import { ensureCheckout } from "./git.js";
import type { Session } from "./io.js";
import { checkSymlinkTokens, gitignoreAdd, makeLink, resolveLinks } from "./links.js";
import { readRepo, refreshHeader } from "./manifest.js";
import { absPath, expandPath, isSymlink, lexists, realPath } from "./paths.js";
import { globalCheckoutDir, loadRemote, type ParsedRemote } from "./remote.js";

interface Checkout {
  path: string;
  global: boolean;
}

function resolveCheckout(
  remote: ParsedRemote,
  localPath: string,
  session: Session,
  baseDir: string,
): Checkout {
  if (localPath === "") {
    return { path: globalCheckoutDir(remote.url, session.env), global: true };
  }
  const expanded = expandPath(localPath, session.env);
  const path = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
  if (path === baseDir || (isAbsolute(path) && dirname(path) === path)) {
    die(`checkout path '${localPath}' must be a concrete directory such as './<repo>'`);
  }
  return { path, global: false };
}

function applyRemote(
  remote: string,
  localToken: string,
  update: boolean,
  symlinkTokens: string[],
  session: Session,
  baseDir: string,
): void {
  const parsed = loadRemote(remote, session);
  checkSymlinkTokens(symlinkTokens);

  const checkout = resolveCheckout(parsed, localToken, session, baseDir);
  ensureCheckout(parsed.url, parsed.rev, checkout.path, update, session);

  let target: string;
  try {
    target = absPath(checkout.path);
  } catch {
    die(`cannot resolve ${checkout.path}`);
  }
  if (parsed.subpath !== "") {
    target = `${target}/${parsed.subpath}`;
    if (!lexists(target)) {
      die(`sub path '${parsed.subpath}' does not exist in ${parsed.url}`);
    }
  }

  const links = resolveLinks(symlinkTokens, session, baseDir);
  for (const link of links) makeLink(link, target, session);

  if (!checkout.global && checkout.path !== baseDir) gitignoreAdd(checkout.path, session);
  if (parsed.subpath !== "" && symlinkTokens.length === 0) {
    session.reporter.warn(
      `no symlink requested; '${parsed.subpath}' is only reachable inside ${checkout.path} (add -s)`,
    );
  }
}

function applyLocal(
  localToken: string,
  symlinkTokens: string[],
  session: Session,
  baseDir: string,
): void {
  if (localToken === "" || localToken === ":auto" || localToken === ":global") {
    usageError("the local path must be an existing file or directory");
  }
  checkSymlinkTokens(symlinkTokens);

  const expanded = expandPath(localToken, session.env);
  const source = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
  if (!existsSync(source)) die(`local path '${source}' does not exist`);

  let sourceAbsolute: string;
  try {
    sourceAbsolute = realPath(source);
  } catch {
    die(`cannot resolve ${source}`);
  }

  const name = basename(source);
  const links = resolveLinks(symlinkTokens, session, baseDir);
  if (links.length === 0) links.push(resolve(baseDir, name));

  for (const link of links) {
    if (existsSync(link) && !isSymlink(link)) {
      let linkReal: string | undefined;
      try {
        linkReal = realPath(link);
      } catch {
        linkReal = undefined;
      }
      if (linkReal === sourceAbsolute) {
        session.reporter.log(`Skipping ${link}: it is the local path itself`);
        continue;
      }
    }
    makeLink(link, sourceAbsolute, session);
  }
}

export function applyRepo(
  remote: string,
  localToken: string,
  update: boolean,
  symlinkTokens: string[],
  session: Session,
  baseDir: string = process.cwd(),
): void {
  if (remote !== "") {
    applyRemote(remote, localToken, update, symlinkTokens, session, baseDir);
  } else {
    applyLocal(localToken, symlinkTokens, session, baseDir);
  }
}

export interface ReplayOptions {
  /** Directory relative tokens resolve from. Defaults to the manifest's directory. */
  baseDir?: string;
  /**
   * Skip creating symlinks. Used when restoring a checkout that is not ready
   * yet (the workspace path does not exist); only remote references can restore.
   */
  link?: boolean;
}

// Run one manifest against its own directory without changing the process cwd,
// so replays are safe inside a server process.
export function replayRepo(
  file: string,
  updateOverride: boolean,
  session: Session,
  options: ReplayOptions = {},
): void {
  const ref = readRepo(file, session);
  const update = updateOverride || ref.update;
  const baseDir = resolve(/* turbopackIgnore: true */ options.baseDir ?? dirname(file));

  if (options.link === false) {
    if (ref.remote === "") {
      die(`manifest '${file}' is local-only; there is no remote to restore it from`);
    }
    applyRepo(ref.remote, ref.local, update, [], session, baseDir);
  } else {
    applyRepo(ref.remote, ref.local, update, ref.symlinks, session, baseDir);
  }
  refreshHeader(file, session);
}

function walkRepos(dir: string, root: boolean, found: string[]): void {
  // Manifests inside a dependency's own git repository are theirs to manage.
  if (!root && lexists(`${dir}/.git`)) return;

  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const path = dir === "." ? `./${entry.name}` : `${dir}/${entry.name}`;
    if (entry.isDirectory()) walkRepos(path, false, found);
    else if (entry.isFile() && entry.name.endsWith(".repo")) found.push(path);
  }
}

// Print .repo files under ".", skipping nested git repositories when recursive.
export function findRepos(recursive: boolean): string[] {
  if (!recursive) {
    return readdirSync(".", { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".repo"))
      .map((entry) => `./${entry.name}`)
      .sort();
  }

  const found: string[] = [];
  walkRepos(".", true, found);
  return found.sort();
}

export function replayAll(recursive: boolean, updateOverride: boolean, session: Session): number {
  const files = findRepos(recursive);
  if (files.length === 0) {
    session.reporter.log(`No .repo files found in this directory${recursive ? " or below" : ""}`);
    return 0;
  }

  let failed = 0;
  for (const file of files) {
    session.reporter.log(`==> ${file}`);
    try {
      replayRepo(file, updateOverride, session);
    } catch (error) {
      failed += 1;
      reportError(session, error);
    }
  }

  if (failed > 0) {
    session.reporter.error(`${failed} of ${files.length} manifest(s) failed`);
    return 1;
  }
  session.reporter.log(`Processed ${files.length} manifest(s)`);
  return 0;
}

export function reportError(session: Session, error: unknown): void {
  if (error instanceof RepoError) {
    if (error.message !== "") session.reporter.error(error.message);
    if (error.exitCode === 2) session.reporter.hint("Run 'repo help' for usage.");
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  session.reporter.error(message);
}
