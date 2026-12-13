import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { die, usageError } from "./errors.js";
import { gitOrigin } from "./git.js";
import type { Session } from "./io.js";
import { readRepo, writeRepo } from "./manifest.js";
import { expandPath, homeDir, isFile, recordPath } from "./paths.js";
import { isGitUrl, loadRemote, parseRemote, remoteName } from "./remote.js";
import { applyRepo } from "./replay.js";

export interface LocalRepo {
  remote: string;
  local: string;
}

export interface AddRepoOptions {
  /** With a remote: checkout directory; without: local path to link. */
  local: string;
  /** Explicit remote; when omitted it is derived from a git work tree. */
  remote?: string;
  /** Symlink tokens; relative ones resolve from `baseDir`. */
  symlinks?: string[];
  update?: boolean;
  /** Manifest file path, ending in `.repo`. Defaults to `./<resource>.repo`. */
  file?: string;
  /** Directory relative tokens resolve from. Defaults to the process cwd. */
  baseDir?: string;
  /** Create checkouts/symlinks now. Defaults to true; set false to only record. */
  apply?: boolean;
}

export interface AddRepoResult {
  file: string;
  remote: string;
  local: string;
  symlinks: string[];
}

function resolveToken(token: string, baseDir: string, session: Session): string {
  if (token === "") return token;
  const expanded = expandPath(token, session.env);
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
}

// Keep checkouts inside the manifest directory relocatable.
function manifestPath(path: string, baseDir: string, session: Session): string {
  const rel = relative(baseDir, path);
  if (rel !== "" && !isAbsolute(rel)) {
    return rel.split(sep).join("/");
  }
  return recordPath(path, homeDir(session.env));
}

// Without an explicit remote, a path inside a git work tree is recorded as a
// reference to that repository's origin, so the manifest restores elsewhere.
export function resolveLocalRepo(
  local: string,
  session: Session,
  baseDir = process.cwd(),
): LocalRepo {
  const source = resolveToken(local, baseDir, session);
  const origin = gitOrigin(source, session);
  if (origin === undefined) return { remote: "", local };

  const candidate = origin.subpath === "" ? origin.url : `${origin.url}/${origin.subpath}`;
  const parsed = parseRemote(candidate);
  if (isGitUrl(origin.url) && parsed.url === origin.url && parsed.subpath === origin.subpath) {
    session.reporter.debug(`recording ${origin.url} (${origin.root}) for ${source}`);
    return { remote: candidate, local: origin.root };
  }
  if (origin.subpath !== "") {
    session.reporter.warn(
      `cannot record remote '${origin.url}': the URL must end in .git to carry a sub path; writing a local-only reference`,
    );
  }
  return { remote: "", local };
}

// Single implementation of "record a reference" shared by the CLI and library
// callers, so both entry points can never drift apart.
export function addRepo(options: AddRepoOptions, session: Session): AddRepoResult {
  const baseDir = options.baseDir ?? process.cwd();
  const update = options.update ?? false;
  const hadRemote = (options.remote ?? "") !== "";
  let remote = options.remote ?? "";
  let local = options.local;
  const symlinks = [...(options.symlinks ?? [])];

  if (local === ":auto" || local === ":global") {
    usageError("':auto' and ':global' are no longer supported; use -l <dir> or omit -l");
  }
  if (!hadRemote && local === "") {
    usageError("without a remote, -l <path> is required");
  }

  const source = resolveToken(local, baseDir, session);

  if (!hadRemote) {
    const derived = resolveLocalRepo(local, session, baseDir);
    remote = derived.remote;
    local = derived.local;
    if (remote !== "" && symlinks.length === 0) {
      const fallback = basename(source);
      if (fallback !== "" && fallback !== "." && fallback !== "..") symlinks.push(fallback);
    }
  }

  if (options.file !== undefined && !options.file.endsWith(".repo")) {
    usageError(`manifest file '${options.file}' must end in .repo`);
  }
  const defaultName = remote !== "" ? remoteName(loadRemote(remote, session)) : basename(source);
  if (defaultName === "" || defaultName === "." || defaultName === "..") {
    usageError(`cannot derive a manifest file from '${remote === "" ? local : remote}'`);
  }
  const file = options.file ?? `./${defaultName}.repo`;

  if (isFile(file)) {
    const existing = readRepo(file, session);
    if (
      existing.remote !== remote ||
      (remote === "" && existing.local !== recordPath(local, homeDir(session.env)))
    ) {
      die(`${file} already describes a different reference; pick another file with -m`);
    }
  }

  // With -r, -l is the checkout directory itself. No -l means the shared cache.
  const checkout = hadRemote
    ? local === ""
      ? ""
      : resolve(baseDir, expandPath(local, session.env))
    : local;
  const manifestDir = resolve(baseDir, dirname(file));
  const recorded =
    hadRemote && checkout !== ""
      ? manifestPath(checkout, manifestDir, session)
      : manifestDir === baseDir
        ? checkout
        : manifestPath(resolveToken(checkout, baseDir, session), manifestDir, session);

  if (options.apply !== false) {
    applyRepo(remote, checkout, update, symlinks, session, baseDir);
  }
  writeRepo(file, remote, recorded, update, symlinks, session);
  return { file, remote, local: recorded, symlinks };
}
