import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "./cli.js";
import type { Reporter, Session } from "./io.js";
import { VERSION } from "./manifest.js";
import { expandPath, normPath, recordPath } from "./paths.js";
import { globalCheckoutDir, isGitUrl, parseRemote, repoName } from "./remote.js";
import { replayRepo } from "./replay.js";

interface Captured {
  logs: string[];
  warnings: string[];
  errors: string[];
  hints: string[];
  debug: string[];
}

function captureReporter(): { reporter: Reporter; captured: Captured } {
  const captured: Captured = { logs: [], warnings: [], errors: [], hints: [], debug: [] };
  return {
    reporter: {
      log: (message) => captured.logs.push(message),
      warn: (message) => captured.warnings.push(message),
      error: (message) => captured.errors.push(message),
      hint: (message) => captured.hints.push(message),
      debug: (message) => captured.debug.push(message),
    },
    captured,
  };
}

let tmp = "";
let work = "";
let env: NodeJS.ProcessEnv = {};
let originalCwd = "";

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, {
    cwd: cwd ?? process.cwd(),
    env,
    encoding: "utf8",
  });
}

function repo(args: string[]) {
  const { reporter, captured } = captureReporter();
  const code = run(args, { env, reporter });
  return { code, captured };
}

function session(): Session {
  const { reporter } = captureReporter();
  return { env, reporter, force: false };
}

function output(captured: Captured): string {
  return [...captured.logs, ...captured.warnings, ...captured.errors, ...captured.hints].join("\n");
}

function makeRemote(name: string): string {
  const dir = join(tmp, "remotes", `${name}.git`);
  mkdirSync(join(dir, "packages/core"), { recursive: true });
  git(["init", "-q"], dir);
  writeFileSync(join(dir, "README.md"), "content\n");
  writeFileSync(join(dir, "packages/core/index.txt"), "core\n");
  git(["add", "-A"], dir);
  git(["commit", "-qm", "init"], dir);
  return `file://${dir}`;
}

function remoteDir(name: string): string {
  return join(tmp, "remotes", `${name}.git`);
}

function cloneRemote(name: string): string {
  mkdirSync(join(tmp, "src"), { recursive: true });
  const dir = join(tmp, "src", name);
  git(["clone", "-q", `file://${remoteDir(name)}`, dir]);
  return realpathSync(dir);
}

function commitTo(name: string, file: string, content: string): void {
  const dir = remoteDir(name);
  writeFileSync(join(dir, file), `${content}\n`);
  git(["add", "-A"], dir);
  git(["commit", "-qm", `update ${file}`], dir);
}

function globalCache(name: string): string {
  return `${env.REPO_CACHE_ROOT}${tmp}/remotes/${name}`;
}

function expectLink(path: string, target?: string): void {
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  if (target !== undefined) expect(readlinkSync(path)).toBe(target);
}

function expectMissing(path: string): void {
  expect(() => lstatSync(path)).toThrow();
}

function readLines(file: string): string[] {
  return readFileSync(file, "utf8").split("\n");
}

function expectLine(file: string, line: string): void {
  expect(readLines(file)).toContain(line);
}

function expectNoLine(file: string, line: string): void {
  expect(readLines(file)).not.toContain(line);
}

function expectCount(file: string, line: string, count: number): void {
  expect(readLines(file).filter((entry) => entry === line)).toHaveLength(count);
}

beforeEach(() => {
  originalCwd = process.cwd();
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "repo-test-")));
  work = join(tmp, "work");
  mkdirSync(work, { recursive: true });
  process.chdir(work);

  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  env = {
    ...process.env,
    HOME: home,
    REPO_CACHE_ROOT: join(tmp, "cache"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  };
  delete env.REPO_VERBOSE;

  writeFileSync(
    join(home, ".gitconfig"),
    [
      "[user]",
      "  name = repo tests",
      "  email = tests@example.invalid",
      "[init]",
      "  defaultBranch = main",
      '[protocol "file"]',
      "  allow = always",
      "[advice]",
      "  detachedHead = false",
      "",
    ].join("\n"),
  );
  git(["init", "-q"]);
});

afterEach(() => {
  try {
    process.chdir(originalCwd);
  } catch {
    // ignore
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("parsing helpers", () => {
  it("splits remotes into url, revision and sub path", () => {
    const cases: Array<[string, string, string, string]> = [
      ["https://github.com/u/r.git", "https://github.com/u/r.git", "", ""],
      ["https://github.com/u/r.git@main", "https://github.com/u/r.git", "main", ""],
      ["https://github.com/u/r.git@main/src", "https://github.com/u/r.git", "main", "src"],
      ["https://github.com/u/r.git/a/b/", "https://github.com/u/r.git", "", "a/b"],
      ["git@github.com:u/r.git", "git@github.com:u/r.git", "", ""],
      ["git@github.com:u/r.git@v1.2.0", "git@github.com:u/r.git", "v1.2.0", ""],
      ["git@github.com:u/r.git@main/src", "git@github.com:u/r.git", "main", "src"],
      ["git@github.com:u/r.git/src", "git@github.com:u/r.git", "", "src"],
      ["file:///tmp/plain", "file:///tmp/plain", "", ""],
    ];
    for (const [input, url, rev, subpath] of cases) {
      expect(parseRemote(input), input).toEqual({ url, rev, subpath });
    }
  });

  it("recognises git URLs", () => {
    for (const value of [
      "https://github.com/u/r.git",
      "https://github.com/u/r",
      "http://h/r.git",
      "git@github.com:u/r.git",
      "git://h/r.git",
      "ssh://git@h/r.git",
      "file:///tmp/r",
      "/srv/r.git",
    ]) {
      expect(isGitUrl(value), value).toBe(true);
    }
    for (const value of ["/local/path", "myrepo", "./dir", "--upload-pack=x", ""]) {
      expect(isGitUrl(value), value).toBe(false);
    }
  });

  it("derives shared cache paths safely", () => {
    const rooted = { ...env, REPO_CACHE_ROOT: "/c" };
    expect(globalCheckoutDir("https://github.com/u/r.git", rooted)).toBe("/c/github.com/u/r");
    expect(globalCheckoutDir("git@github.com:u/r.git", rooted)).toBe("/c/github.com/u/r");
    expect(globalCheckoutDir("https://user:token@github.com/u/r.git", rooted)).toBe(
      "/c/github.com/u/r",
    );
    expect(globalCheckoutDir("ssh://git@h/u/r.git", rooted)).toBe("/c/h/u/r");
    expect(globalCheckoutDir("file:///tmp/r.git", rooted)).toBe("/c/tmp/r");
    expect(() => globalCheckoutDir("https://h/../../etc.git", rooted)).toThrow(/safe cache path/u);
  });

  it("expands only ~ and environment variables", () => {
    const local: NodeJS.ProcessEnv = { ...env, MY_DIR: "/data" };
    expect(expandPath("~", local)).toBe(local.HOME);
    expect(expandPath("~/x", local)).toBe(`${local.HOME}/x`);
    expect(expandPath("$MY_DIR/x", local)).toBe("/data/x");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: testing literal ${VAR} expansion
    expect(expandPath("${MY_DIR}-y/z", local)).toBe("/data-y/z");
    expect(expandPath("a~b", local)).toBe("a~b");
    expect(expandPath("$(touch pwned)", local)).toBe("$(touch pwned)");
    expect(expandPath("`touch pwned`", local)).toBe("`touch pwned`");
    expect(() => expandPath("$NOT_DEFINED_ANYWHERE/x", local)).toThrow(/is not set/u);
  });

  it("writes home paths with a tilde", () => {
    const home = env.HOME ?? "";
    expect(recordPath(`${home}/a/b`, home)).toBe("~/a/b");
    expect(recordPath(home, home)).toBe("~");
    expect(recordPath("/elsewhere", home)).toBe("/elsewhere");
    expect(recordPath(`${home}-not-home`, home)).toBe(`${home}-not-home`);
  });

  it("normalises relative paths for comparisons", () => {
    expect(normPath("./a/")).toBe("a");
    expect(normPath("././a")).toBe("a");
    expect(normPath("a//")).toBe("a");
    expect(normPath("./")).toBe(".");
    expect(normPath("/")).toBe("/");
  });

  it("derives repository names", () => {
    expect(repoName("https://github.com/u/r.git/")).toBe("r");
    expect(repoName("git@github.com:u/r.git")).toBe("r");
    expect(repoName("host:repo.git")).toBe("repo");
  });
});

describe("CLI basics", () => {
  it("shows help for help, --help, -h and no arguments", () => {
    for (const args of [[], ["help"], ["--help"], ["-h"], ["-v"]]) {
      const { code, captured } = repo(args);
      expect(code).toBe(0);
      const text = output(captured);
      expect(text).toContain("Usage:");
      expect(text).toContain("repo get -r <remote>");
      expect(text).toContain("-l .");
      expect(text).toContain(".repo format");
      expect(text).toContain("REPO_CACHE_ROOT");
    }
  });

  it("shows help after a subcommand", () => {
    for (const args of [["get", "-h"]]) {
      const { code, captured } = repo(args);
      expect(code).toBe(0);
      expect(output(captured)).toContain("Usage:");
    }
  });

  it("prints the version", () => {
    for (const args of [["version"], ["--version"], ["-V"]]) {
      const { code, captured } = repo(args);
      expect(code).toBe(0);
      expect(output(captured)).toBe(`repo ${VERSION}`);
    }
  });

  it("keeps VERSION in sync with package.json", () => {
    const file = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it("returns exit code 2 for usage errors", () => {
    expect(repo(["frobnicate"]).code).toBe(2);
    expect(output(repo(["frobnicate"]).captured)).toContain("unknown command");
    expect(repo(["get", "-s"]).code).toBe(2);
    expect(output(repo(["get", "-s"]).captured)).toContain("requires a symlink path");
    expect(repo(["get", "-l"]).code).toBe(2);
    expect(output(repo(["get", "-l"]).captured)).toContain("requires a checkout path");
    expect(repo(["get", "--bogus"]).code).toBe(2);
    expect(output(repo(["get", "-g"]).captured)).toContain("unknown option");
    expect(output(repo(["get", "-n", "x"]).captured)).toContain("unknown option");
    const badManifest = repo(["get", "-r", "https://host/r.git", "-m", "./x"]);
    expect(badManifest.code).toBe(2);
    expect(output(badManifest.captured)).toContain("ending in .repo");
    expect(repo(["get", "-r"]).code).toBe(2);
    expect(repo(["get", "README.md"]).code).toBe(2);
    expect(repo(["get", "*"]).code).toBe(2);
    expect(output(repo(["get", "*"]).captured)).toContain("expected a .repo file, got '*'");
  });
});

describe("get: remote references", () => {
  it("installs into the shared cache when -l is omitted", () => {
    const url = makeRemote("cached");
    const cache = globalCache("cached");
    const { code } = repo(["get", "-r", url]);
    expect(code).toBe(0);
    expect(existsSync(`${cache}/.git`)).toBe(true);
    expectMissing("cached");
    expectLine("cached.repo", `remote: ${url}`);
    expectNoLine("cached.repo", "local:");
    expectLine("cached.repo", "# Managed by repo - https://www.npmjs.com/package/@contagxt/repo");
  });

  it("checks out into an explicit path under the current directory", () => {
    const url = makeRemote("here");
    const here = join(tmp, "here");
    mkdirSync(here);
    process.chdir(here);

    const { code } = repo(["get", "-r", url, "-l", "./here"]);
    expect(code).toBe(0);
    expect(existsSync("here/.git")).toBe(true);
    expect(readFileSync("here/README.md", "utf8")).toBe("content\n");
    expectLine("here.repo", "local: here");
    expectMissing(".gitignore");
  });

  it("uses -l as the checkout path and -m as the manifest path", () => {
    const url = makeRemote("tools");
    const { code } = repo(["get", "-r", url, "-l", "./tools", "-m", "./tools.repo"]);
    expect(code).toBe(0);
    expect(existsSync("tools/.git")).toBe(true);
    expect(existsSync("tools/README.md")).toBe(true);
    expectLine("tools.repo", `remote: ${url}`);
    expectLine("tools.repo", "local: tools");
    expectLine("tools.repo", "# Managed by repo - https://www.npmjs.com/package/@contagxt/repo");
    expectLine(".gitignore", "/tools");
    expectNoLine(".gitignore", "tools.repo");
  });

  it("rejects -l . and reuses a checkout with the same remote", () => {
    const url = makeRemote("reuse");
    const rejected = repo(["get", "-r", url, "-l", "."]);
    expect(rejected.code).toBe(2);
    expect(output(rejected.captured)).toContain("concrete path");

    expect(repo(["get", "-r", url, "-l", "./reuse"]).code).toBe(0);
    expect(repo(["get", "-r", url, "-l", "./reuse"]).code).toBe(0);
    expect(existsSync("reuse/.git")).toBe(true);
  });

  it("refuses to reuse a checkout with a different remote", () => {
    const first = makeRemote("first");
    const second = makeRemote("second");
    expect(repo(["get", "-r", first, "-l", "./target"]).code).toBe(0);

    const { code, captured } = repo(["get", "-r", second, "-l", "./target", "-m", "./other.repo"]);
    expect(code).toBe(1);
    expect(output(captured)).toContain("different remote");
    expectMissing("other.repo");
    expect(git(["remote", "get-url", "origin"], "target").trim()).toBe(first);
  });

  it("refreshes the managed header on replay and keeps other comments", () => {
    const outside = join(tmp, "outside/workspace");
    mkdirSync(outside, { recursive: true });
    expect(repo(["get", "-l", outside]).code).toBe(0);

    const current = "# Managed by repo - https://www.npmjs.com/package/@contagxt/repo";
    const text = readFileSync("workspace.repo", "utf8");
    writeFileSync(
      "workspace.repo",
      text
        .replace(current, "# Managed by repo - https://example.invalid/old")
        .replace("\nlocal:", "\n# keep me\n\nlocal:"),
    );

    expect(repo(["get"]).code).toBe(0);
    expectLine("workspace.repo", current);
    expectLine("workspace.repo", "# keep me");
  });

  it("rejects -R when adding a reference", () => {
    const url = makeRemote("rec");
    const { code, captured } = repo(["get", "-R", "-r", url]);
    expect(code).toBe(2);
    expect(output(captured)).toContain("only applies");
    expectMissing("rec");
  });

  it("supports shared checkouts linked into several paths", () => {
    const url = makeRemote("shared");
    const cache = globalCache("shared");
    expect(repo(["get", "-r", url, "-s", "./shared", "-s", "./shared2"]).code).toBe(0);
    expect(existsSync(`${cache}/.git`)).toBe(true);
    expectLink("shared", cache);
    expectLink("shared2", cache);
    expectNoLine("shared.repo", "local:");
    expectLine("shared.repo", "symlink: ./shared");
    expectLine("shared.repo", "symlink: ./shared2");

    expect(repo(["get", "-r", url, "-s", "./other", "-m", "./other.repo"]).code).toBe(0);
    expectLink("other", cache);
  });

  it("uses explicit checkout and manifest paths", () => {
    const url = makeRemote("hello");
    expect(repo(["get", "-r", url, "-l", "./hello", "-s", "./hello2", "-s", "./hello3"]).code).toBe(
      0,
    );
    expect(existsSync("hello/.git")).toBe(true);
    expectLink("hello2", join(work, "hello"));
    expectLink("hello3", join(work, "hello"));
    expectLine("hello.repo", "local: hello");

    expect(repo(["get", "-r", url, "-l", "./vendor/lib", "-m", "./config/lib.repo"]).code).toBe(0);
    expect(existsSync("vendor/lib/.git")).toBe(true);
    expectLine("config/lib.repo", "local: ../vendor/lib");
    expectLine("vendor/.gitignore", "/lib");
    expect(repo(["get", "config/lib.repo"]).code).toBe(0);
  });

  it("links only a sub path of a repository", () => {
    const url = makeRemote("mono");
    expect(
      repo([
        "get",
        "-r",
        `${url}/packages/core`,
        "-l",
        "./mono",
        "-m",
        "./mono.repo",
        "-s",
        "./core",
      ]).code,
    ).toBe(0);
    expect(existsSync("mono/.git")).toBe(true);
    expectLink("core", join(work, "mono/packages/core"));
    expect(readFileSync("core/index.txt", "utf8")).toBe("core\n");
    expectLine("mono.repo", `remote: ${url}/packages/core`);

    const second = repo([
      "get",
      "-r",
      `${url}/packages/core`,
      "-m",
      "./core-nolink.repo",
      "-l",
      "./other",
    ]);
    expect(second.code).toBe(0);
    expect(output(second.captured)).toContain("add -s");
  });

  it("fails when the sub path is missing", () => {
    const url = makeRemote("mono");
    const { code, captured } = repo(["get", "-r", `${url}/does/not/exist`, "-s", "./x"]);
    expect(code).toBe(1);
    expect(output(captured)).toContain("does not exist");
    expectMissing("x.repo");
    expectMissing("exist.repo");
  });

  it("rejects .. in sub paths", () => {
    const url = makeRemote("mono");
    const { code, captured } = repo(["get", "-r", `${url}/../../etc`, "-s", "./x"]);
    expect(code).toBe(1);
    expect(output(captured)).toContain("must not contain '..'");
  });

  it("checks out branches, tags and pinned commits", () => {
    const url = makeRemote("rev");
    const dir = remoteDir("rev");
    const first = git(["rev-parse", "HEAD"], dir).trim();
    git(["checkout", "-qb", "dev"], dir);
    commitTo("rev", "dev.txt", "dev");
    git(["checkout", "-q", "main"], dir);

    expect(repo(["get", "-r", `${url}@dev`, "-m", "./rev-dev.repo", "-l", "./rev-dev"]).code).toBe(
      0,
    );
    expect(existsSync("rev-dev/dev.txt")).toBe(true);

    expect(
      repo(["get", "-r", `${url}@${first}`, "-m", "./rev-pinned.repo", "-l", "./rev-pinned"]).code,
    ).toBe(0);
    expect(git(["rev-parse", "HEAD"], "rev-pinned").trim()).toBe(first);

    commitTo("rev", "later.txt", "later");
    const updated = repo(["get", "-u", "rev-pinned.repo"]);
    expect(updated.code).toBe(0);
    expect(output(updated.captured)).toContain("pinned");
    expect(git(["rev-parse", "HEAD"], "rev-pinned").trim()).toBe(first);
  });

  it("rejects invalid and unreachable remotes", () => {
    const invalid = repo(["get", "-r", "not-a-url"]);
    expect(invalid.code).toBe(1);
    expect(output(invalid.captured)).toContain("invalid remote");

    const unreachable = repo(["get", "-r", `file://${tmp}/nowhere.git`]);
    expect(unreachable.code).toBe(1);
    expectMissing("nowhere.repo");
  });

  it("links across directories with absolute targets", () => {
    const url = makeRemote("skills");
    expect(
      repo(["get", "-r", url, "-l", "./skills", "-s", ".agents/skills/x", "-s", ".claude/skills/x"])
        .code,
    ).toBe(0);
    expectLink(".agents/skills/x", join(work, "skills"));
    expect(readFileSync(".claude/skills/x/README.md", "utf8")).toBe("content\n");
    expectLine(".agents/skills/.gitignore", "/x");
  });

  it("fast-forwards checkouts when the manifest asks for updates", () => {
    const url = makeRemote("upd");
    expect(repo(["get", "-r", url, "-l", "./upd", "-u"]).code).toBe(0);
    expectLine("upd.repo", "flags: update");
    commitTo("upd", "new.txt", "fresh");
    expect(repo(["get", "upd.repo"]).code).toBe(0);
    expect(readFileSync("upd/new.txt", "utf8")).toBe("fresh\n");
  });

  it("does not update unless requested or overridden", () => {
    const url = makeRemote("upd");
    expect(repo(["get", "-r", url, "-l", "./upd"]).code).toBe(0);
    commitTo("upd", "new.txt", "fresh");
    expect(repo(["get", "upd.repo"]).code).toBe(0);
    expectMissing("upd/new.txt");
    expect(repo(["get", "-u", "upd.repo"]).code).toBe(0);
    expect(existsSync("upd/new.txt")).toBe(true);
  });
});

describe("get: local references", () => {
  it("links a local directory at explicit paths", () => {
    mkdirSync("source");
    writeFileSync("source/file.txt", "payload\n");
    expect(repo(["get", "-l", "./source", "-s", "./source2", "-s", "./source3"]).code).toBe(0);
    expectLink("source2", join(work, "source"));
    expectLink("source3", join(work, "source"));
    expectLine("source.repo", "local: ./source");
    expectLine("source.repo", "symlink: ./source2");
    expectNoLine("source.repo", "remote:");
  });

  it("links a local directory under its basename by default", () => {
    const outside = join(tmp, "outside/workspace");
    mkdirSync(outside, { recursive: true });
    expect(repo(["get", "-l", outside]).code).toBe(0);
    expectLink("workspace", outside);
    expectLine(".gitignore", "/workspace");
  });

  it("records the git origin of a path inside a work tree", () => {
    makeRemote("mono");
    const clone = cloneRemote("mono");
    const url = `file://${remoteDir("mono")}`;

    expect(repo(["get", "-l", join(clone, "packages/core")]).code).toBe(0);

    expectLine("core.repo", `remote: ${url}/packages/core`);
    expectLine("core.repo", `local: ${clone}`);
    expectLink("core", join(clone, "packages/core"));
    expectLine(".gitignore", "/core");
  });

  it("replays a recorded origin without cloning again", () => {
    makeRemote("mono");
    const clone = cloneRemote("mono");
    expect(repo(["get", "-l", join(clone, "packages/core")]).code).toBe(0);

    const replay = repo(["get"]);
    expect(replay.code).toBe(0);
    expect(output(replay.captured)).not.toContain("Cloning");
    expectLink("core", join(clone, "packages/core"));
  });

  it("records the repository root itself", () => {
    makeRemote("rooted");
    const clone = cloneRemote("rooted");
    const url = `file://${remoteDir("rooted")}`;

    expect(repo(["get", "-l", clone]).code).toBe(0);

    expectLine("rooted.repo", `remote: ${url}`);
    expectLine("rooted.repo", `local: ${clone}`);
    expectLink("rooted", clone);
  });

  it("keeps local-only references for work trees without an origin remote", () => {
    const dir = join(tmp, "plain");
    mkdirSync(join(dir, "sub"), { recursive: true });
    git(["init", "-q"], dir);

    expect(repo(["get", "-l", join(dir, "sub")]).code).toBe(0);

    expectNoLine("sub.repo", "remote:");
    expectLine("sub.repo", `local: ${join(dir, "sub")}`);
    expectLink("sub", join(dir, "sub"));
  });

  it("falls back when the origin cannot carry a sub path", () => {
    makeRemote("plainurl");
    const clone = cloneRemote("plainurl");
    git(["remote", "set-url", "origin", "https://example.invalid/plainurl"], clone);

    const target = join(clone, "packages/core");
    const { code, captured } = repo(["get", "-l", target]);
    expect(code).toBe(0);
    expect(output(captured)).toContain("must end in .git");
    expectNoLine("core.repo", "remote:");
    expectLine("core.repo", `local: ${target}`);
    expectLink("core", target);
  });

  it("skips a link that points at the local path itself", () => {
    writeFileSync("target_file", "x\n");
    const { code, captured } = repo(["get", "-l", "./target_file", "-s", "./target_file"]);
    expect(code).toBe(0);
    expect(output(captured)).toContain("is the local path itself");
    expect(lstatSync("target_file").isSymbolicLink()).toBe(false);
  });

  it("resolves symlinked local sources", () => {
    const real = join(tmp, "real");
    mkdirSync(real);
    symlinkSync(real, join(tmp, "alias"));
    expect(repo(["get", "-l", join(tmp, "alias"), "-s", "./x"]).code).toBe(0);
    expectLink("x", real);
  });

  it("rejects missing and removed token paths", () => {
    expect(repo(["get", "-l", "./missing"]).code).toBe(1);
    for (const token of [":auto", ":global"]) {
      const { code, captured } = repo(["get", "-l", token]);
      expect(code).toBe(2);
      expect(output(captured)).toContain("no longer supported");
    }
  });

  it("keeps environment variables and tildes in the manifest", () => {
    mkdirSync("shared/data", { recursive: true });
    mkdirSync(join(env.HOME ?? "", "stuff"), { recursive: true });
    env.MY_SHARED_PATH = "./shared/data";

    expect(repo(["get", "-l", "$MY_SHARED_PATH", "-s", "./data"]).code).toBe(0);
    expectLine("data.repo", "local: $MY_SHARED_PATH");
    expectLine("data.repo", "symlink: ./data");
    expectLink("data", join(work, "shared/data"));

    expect(repo(["get", "-l", `${env.HOME}/stuff`, "-s", `${env.HOME}/stuff-link`]).code).toBe(0);
    expectLine("stuff.repo", "local: ~/stuff");
    expectLine("stuff.repo", "symlink: ~/stuff-link");
  });

  it("validates symlink tokens", () => {
    mkdirSync("src");
    expect(repo(["get", "-l", "./src", "-s", ":global"]).code).toBe(2);
    const duplicate = repo(["get", "-l", "./src", "-s", "./a", "-s", "./a"]);
    expect(duplicate.code).toBe(2);
    expect(output(duplicate.captured)).toContain("duplicate");
  });

  it("refuses to clobber real files unless forced", () => {
    mkdirSync("src");
    mkdirSync("precious");
    writeFileSync("precious/data", "keep\n");

    const blocked = repo(["get", "-l", "./src", "-s", "./precious"]);
    expect(blocked.code).toBe(1);
    expect(output(blocked.captured)).toContain("not a symlink");
    expect(readFileSync("precious/data", "utf8")).toBe("keep\n");

    expect(repo(["get", "-f", "-l", "./src", "-s", "./precious"]).code).toBe(0);
    expectLink("precious", join(work, "src"));
  });

  it("replaces a stale symlink", () => {
    mkdirSync("a");
    mkdirSync("b");
    symlinkSync(join(work, "a"), "link");
    expect(repo(["get", "-l", "./b", "-s", "./link"]).code).toBe(0);
    expectLink("link", join(work, "b"));
  });
});

describe("manifests", () => {
  it("rewrites a manifest without duplicating fields and keeps comments", () => {
    const url = makeRemote("dup");
    expect(repo(["get", "-r", url, "-s", "./dup-link"]).code).toBe(0);
    const original = readFileSync("dup.repo", "utf8");
    writeFileSync("dup.repo", `# my note\n${original}`);
    expect(repo(["get", "-r", url, "-s", "./dup-link"]).code).toBe(0);
    expectCount("dup.repo", `remote: ${url}`, 1);
    expectCount("dup.repo", "symlink: ./dup-link", 1);
    expectLine("dup.repo", "# my note");
  });

  it("refuses to reuse a manifest file for a different reference", () => {
    const one = makeRemote("one");
    const two = makeRemote("two");
    expect(repo(["get", "-r", one, "-l", "./utils", "-m", "./utils.repo"]).code).toBe(0);

    const collision = repo(["get", "-r", two, "-l", "./utils-two", "-m", "./utils.repo"]);
    expect(collision.code).toBe(1);
    expect(output(collision.captured)).toContain("different reference");
    expectLine("utils.repo", `remote: ${one}`);
    expect(repo(["get", "-r", two, "-m", "./utils2.repo"]).code).toBe(0);
  });

  it("replays manifests idempotently", () => {
    const url = makeRemote("idem");
    expect(repo(["get", "-r", url, "-s", "./idem", "-s", "./idem2"]).code).toBe(0);
    expect(repo(["get", "idem.repo"]).code).toBe(0);
    expect(repo(["get", "idem.repo"]).code).toBe(0);
    expectLink("idem");
    expectLink("idem2");
    expectMissing("idem3");
    expectCount(".gitignore", "/idem2", 1);
  });

  it("resolves relative paths from the manifest directory", () => {
    const url = makeRemote("portable");
    mkdirSync("proj");
    mkdirSync(join(tmp, "assets"));
    writeFileSync("proj/portable.repo", `remote: ${url}\nlocal: portable\nsymlink: ./portable2\n`);
    writeFileSync("proj/local.repo", "local: $PORTABLE_ASSETS\nsymlink: ./assets\n");

    process.chdir(tmp);
    env.PORTABLE_ASSETS = "../../assets";
    const { code } = repo(["get", join(work, "proj/portable.repo"), join(work, "proj/local.repo")]);
    expect(code).toBe(0);
    expect(existsSync(join(work, "proj/portable/.git"))).toBe(true);
    expectLink(join(work, "proj/portable2"), join(work, "proj/portable"));
    expectLink(join(work, "proj/assets"), join(tmp, "assets"));
  });

  it("replays a manifest from another directory without changing the cwd", () => {
    const url = makeRemote("portable");
    mkdirSync("proj");
    const file = join(work, "proj/portable.repo");
    writeFileSync(file, `remote: ${url}\nlocal: portable\nsymlink: ./portable2\n`);

    process.chdir(tmp);
    try {
      replayRepo(file, false, session());
      expect(process.cwd()).toBe(tmp);
    } finally {
      process.chdir(work);
    }

    expect(existsSync(join(work, "proj/portable/.git"))).toBe(true);
    expectLink(join(work, "proj/portable2"), join(work, "proj/portable"));
  });

  it("restores a remote checkout without creating links", () => {
    const url = makeRemote("migrate");
    writeFileSync("migrate.repo", `remote: ${url}\nlocal: migrate\nsymlink: ./linked\n`);

    replayRepo("migrate.repo", false, session(), { link: false });

    expect(existsSync("migrate/.git")).toBe(true);
    expectMissing("linked");
  });

  it("refuses to restore a local-only manifest without links", () => {
    mkdirSync("source");
    writeFileSync("local.repo", "local: ./source\nsymlink: ./linked\n");

    expect(() => replayRepo("local.repo", false, session(), { link: false })).toThrow(
      /local-only/u,
    );
    expectMissing("linked");
  });

  it("restores a fresh clone to a clean git status", () => {
    const url = makeRemote("dep");
    expect(repo(["get", "-r", url, "-l", "./dep", "-s", "./linked"]).code).toBe(0);
    git(["add", "-A"]);
    git(["commit", "-qm", "add dep"]);

    const fresh = join(tmp, "fresh");
    git(["clone", "-q", work, fresh]);
    process.chdir(fresh);
    expect(existsSync("dep.repo")).toBe(true);
    expectMissing("dep");

    expect(repo(["get"]).code).toBe(0);
    expect(existsSync("dep/.git")).toBe(true);
    expectLink("linked", join(fresh, "dep"));
    expect(git(["status", "--porcelain"])).toBe("");
  });

  it("replays every manifest when given no arguments", () => {
    const url = makeRemote("plain");
    writeFileSync("plain.repo", `remote: ${url}\nlocal: plain\n`);

    const { code, captured } = repo(["get"]);
    expect(code).toBe(0);
    expect(existsSync("plain/.git")).toBe(true);
    expect(output(captured)).toContain("Processed 1 manifest(s)");
  });

  it("replays all manifests, recursively when asked", () => {
    const top = makeRemote("top");
    const nested = makeRemote("nested");
    writeFileSync("top.repo", `remote: ${top}\nlocal: top\n`);
    mkdirSync("sub");
    writeFileSync("sub/nested.repo", `remote: ${nested}\nlocal: nested\n`);

    expect(repo(["get"]).code).toBe(0);
    expect(existsSync("top/.git")).toBe(true);
    expectMissing("sub/nested");

    const recursive = repo(["get", "-R"]);
    expect(recursive.code).toBe(0);
    expect(existsSync("sub/nested/.git")).toBe(true);
    expect(output(recursive.captured)).toContain("Processed 2 manifest(s)");
  });

  it("skips manifests inside nested git repositories", () => {
    const url = makeRemote("inner");
    mkdirSync("vendored");
    git(["init", "-q"], "vendored");
    writeFileSync("vendored/inner.repo", `remote: ${url}\n`);

    const { code, captured } = repo(["get", "-R"]);
    expect(code).toBe(0);
    expectMissing("vendored/inner");
    expect(output(captured)).toContain("No .repo files found");
  });

  it("reports per-manifest failures and continues", () => {
    const good = makeRemote("good");
    writeFileSync("a-good.repo", `remote: ${good}\nlocal: good\n`);
    writeFileSync("b-bad.repo", `remote: file://${tmp}/missing.git\n`);
    writeFileSync("c-bad.repo", "local: ./nope\n");

    const { code, captured } = repo(["get"]);
    expect(code).toBe(1);
    expect(existsSync("good/.git")).toBe(true);
    expect(output(captured)).toContain("2 of 3 manifest(s) failed");
  });

  it("reports when there are no manifests", () => {
    for (const args of [["get"], ["get", "-R"]]) {
      const { code, captured } = repo(args);
      expect(code).toBe(0);
      expect(output(captured)).toContain("No .repo files found in this directory");
    }
  });

  it("uses the shared cache for manifests without local and supports empty remote lines", () => {
    const url = makeRemote("legacy");
    writeFileSync("pure.repo", `remote: ${url}\nsymlink: ./pure\n`);
    mkdirSync("source");
    writeFileSync("local.repo", "remote: \nlocal: ./source\nsymlink: ./mylink\n");

    expect(repo(["get", "pure.repo", "local.repo"]).code).toBe(0);
    expectLink("pure", globalCache("legacy"));
    expectLink("mylink", join(work, "source"));
  });

  it("rejects removed tokens in manifests", () => {
    const url = makeRemote("tokens");
    writeFileSync("local-token.repo", `remote: ${url}\nlocal: :global\n`);
    writeFileSync("link-token.repo", `remote: ${url}\nsymlink: :auto\n`);
    writeFileSync("flag-token.repo", `remote: ${url}\nflags: global\n`);

    for (const file of ["local-token.repo", "link-token.repo", "flag-token.repo"]) {
      const { code, captured } = repo(["get", file]);
      expect(code).toBe(1);
      expect(output(captured)).toContain("no longer supported");
    }
  });

  it("handles CRLF and comments", () => {
    mkdirSync("source");
    writeFileSync("w.repo", "# comment\r\n\r\nlocal: ./source\r\nsymlink: ./crlf\r\n");
    expect(repo(["get", "w.repo"]).code).toBe(0);
    expectLink("crlf", join(work, "source"));
  });

  it("never evaluates code from a manifest", () => {
    writeFileSync("evil.repo", `local: $(touch ${tmp}/pwned)\n`);
    writeFileSync("evil2.repo", `local: ./x\nsymlink: \`touch ${tmp}/pwned2\`\n`);
    mkdirSync("x");

    repo(["get", "evil.repo", "evil2.repo"]);
    expectMissing(`${tmp}/pwned`);
    expectMissing(`${tmp}/pwned2`);
  });

  it("fails on undefined environment variables", () => {
    writeFileSync("u.repo", "local: $SURELY_UNDEFINED_VAR/x\n");
    const { code, captured } = repo(["get", "u.repo"]);
    expect(code).toBe(1);
    expect(output(captured)).toContain("is not set");
  });
});

describe(".gitignore handling", () => {
  it("adds one entry per link and respects existing patterns", () => {
    mkdirSync("src");
    writeFileSync(".gitignore", "node_modules");
    expect(repo(["get", "-l", "./src", "-s", "./a"]).code).toBe(0);
    expectLine(".gitignore", "node_modules");
    expectLine(".gitignore", "/a");

    writeFileSync(".gitignore", `${readFileSync(".gitignore", "utf8")}b/\n`);
    expect(repo(["get", "-l", "./src", "-s", "./b", "-m", "./src-b.repo"]).code).toBe(0);
    expectNoLine(".gitignore", "/b");

    writeFileSync(".gitignore", `${readFileSync(".gitignore", "utf8")}ignored-*\n`);
    expect(repo(["get", "-l", "./src", "-s", "./ignored-c", "-m", "./src-c.repo"]).code).toBe(0);
    expectNoLine(".gitignore", "/ignored-c");
  });

  it("does not touch .gitignore outside a git work tree", () => {
    const plain = join(tmp, "plain");
    mkdirSync(join(plain, "src"), { recursive: true });
    process.chdir(plain);
    expect(repo(["get", "-l", "./src", "-s", "./a"]).code).toBe(0);
    expectMissing(join(plain, ".gitignore"));
  });
});
