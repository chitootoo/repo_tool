import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { die } from "./errors.js";
import type { Session } from "./io.js";
import { homeDir, recordPath } from "./paths.js";

export const VERSION = "0.1.1";
export const HOMEPAGE = "https://www.npmjs.com/package/@contagxt/repo";
const HEADER_PREFIX = "# Managed by repo - ";
const HEADER = `${HEADER_PREFIX}${HOMEPAGE}`;

function rejectToken(file: string, key: string, value: string): void {
  if (value === ":auto" || value === ":global") {
    die(`${file}: '${value}' is no longer supported for '${key}'; use a path or omit the field`);
  }
}

export interface RepoManifest {
  remote: string;
  local: string;
  update: boolean;
  symlinks: string[];
}

export function readRepo(file: string, session: Session): RepoManifest {
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    die(`manifest '${file}' does not exist`);
  }

  let remote = "";
  let local = "";
  let update = false;
  const symlinks: string[] = [];

  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;

    const separator = line.indexOf(":");
    if (separator === -1) {
      session.reporter.warn(`${file}: ignoring malformed line '${line}'`);
      continue;
    }

    const key = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
    switch (key) {
      case "remote":
        remote = value;
        break;
      case "local":
        rejectToken(file, key, value);
        local = value;
        break;
      case "symlink":
        rejectToken(file, key, value);
        if (value !== "") symlinks.push(value);
        break;
      case "flags":
        for (const flag of value.split(/\s+/u).filter(Boolean)) {
          if (flag === "update") update = true;
          else if (flag === "global") {
            die(
              `${file}: 'flags: global' is no longer supported; omit 'local' for the shared cache`,
            );
          } else session.reporter.warn(`${file}: unknown flag '${flag}'`);
        }
        break;
      default:
        session.reporter.warn(`${file}: ignoring unknown key '${key}'`);
    }
  }

  if (remote === "" && local === "") {
    die(`manifest '${file}' has neither 'remote' nor 'local'`);
  }
  return { remote, local, update, symlinks };
}

export function writeRepo(
  file: string,
  remote: string,
  localToken: string,
  update: boolean,
  symlinks: string[],
  session: Session,
): void {
  let header: string[];
  if (existsSync(file)) {
    header = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("#"))
      .map((line) => (line.startsWith(HEADER_PREFIX) ? HEADER : line));
  } else {
    header = [HEADER];
  }

  const home = homeDir(session.env);
  const lines: string[] = [];
  if (header.length > 0) lines.push(header.join("\n"), "");
  if (remote !== "") lines.push(`remote: ${remote}`);
  if (localToken !== "") lines.push(`local: ${recordPath(localToken, home)}`);
  for (const symlink of symlinks) {
    if (symlink !== "") lines.push(`symlink: ${recordPath(symlink, home)}`);
  }
  if (update) lines.push("flags: update");

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${lines.join("\n")}\n`);
  session.reporter.log(`Wrote ${file}`);
}

// Point the managed header line at the current homepage. Other comments are
// left alone, so hand-written notes survive an upgrade. Returns whether the
// file changed.
export function refreshHeader(file: string, session: Session): boolean {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const lines = text.split("\n");
  const index = lines.findIndex((line) => line.startsWith(HEADER_PREFIX));
  if (index === -1 || lines[index] === HEADER) return false;
  lines[index] = HEADER;
  writeFileSync(file, lines.join("\n"));
  session.reporter.log(`Updated the header in ${file}`);
  return true;
}
