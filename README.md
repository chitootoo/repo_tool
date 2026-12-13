# repo

**Use code from other repositories without copying it.** Commit a tiny `.repo` file instead of a vendored copy or a git submodule. `repo` clones the repo (or links one folder of it, or a local directory) where your workspace expects it, and keeps the result out of git.

```console
$ repo get -r https://github.com/anthropics/skills.git/skills/skill-creator \
            -s .agents/skills/skill-creator -s .claude/skills/skill-creator
Cloning https://github.com/anthropics/skills.git into ~/.contagxt/repos/github.com/anthropics/skills
Linked .agents/skills/skill-creator -> ~/.contagxt/repos/github.com/anthropics/skills/skills/skill-creator
Added /skill-creator to .agents/skills/.gitignore
Linked .claude/skills/skill-creator -> ~/.contagxt/repos/github.com/anthropics/skills/skills/skill-creator
Added /skill-creator to .claude/skills/.gitignore
Wrote ./skill-creator.repo
```

Commit `skill-creator.repo` and the two `.gitignore` files. A teammate who clones the workspace runs `repo get -R` and gets the same layout.

## Why

Projects keep needing things that live somewhere else:

- a sub-repository inside a monorepo that you do not want to vendor or wire up as a submodule;
- one folder of a big repository, such as a single skill from a skills collection;
- the same checkout in several places at once, such as `.agents/skills/` for Codex and `.claude/skills/` for Claude Code;
- a directory from elsewhere on your machine that a tool expects inside the workspace.

Copying goes stale and bloats history. Submodules check out the whole repository at one path and need extra commands from everyone. Hand-made symlinks are not reproducible. `repo` records *what* you depend on and *where* it should appear, and rebuilds that on any machine with one command.

|  | Vendored copy | git submodule | **repo** |
| --- | --- | --- | --- |
| What gets committed | the whole dependency | a gitlink + `.gitmodules` | a tiny `.repo` text file |
| Use only one subfolder | yes, by copying | no, the whole repo | yes |
| One clone shared by many paths and workspaces | no | no | yes (default) |
| Link a local directory | no | no | yes |
| Exact commit pinned by default | yes | yes | no: follows a branch unless you pin `@<sha>` |
| Works on Windows without symlinks | yes | yes | no |

If you need a byte-for-byte reproducible build, pin a commit (`@<sha>`) or use a submodule.

## Install

Requires Node.js 22 or newer and git.

```sh
npm install -g @contagxt/repo
# or
pnpm add -g @contagxt/repo
```

Linux, macOS and WSL are supported. Windows is not supported because the tool relies on symbolic links.

## Usage

```sh
# Clone a repo into the shared cache and record tools.repo (the default)
repo get -r https://github.com/example/tools.git

# Check out into ./tools
repo get -r https://github.com/example/tools.git -l ./tools

# Check out into ./vendor/tools
repo get -r https://github.com/example/tools.git -l ./vendor/tools

# Write the manifest to ./config/lib.repo while checking out into ./vendor/lib
repo get -r https://github.com/example/tools.git -l ./vendor/lib -m ./config/lib.repo

# Link only one folder of a repo, pinned to a tag
repo get -r https://github.com/example/mono.git@v2.1.0/packages/ui -s ./ui

# The shared checkout is linked into several places (and reused by other workspaces)
repo get -r https://github.com/example/skills.git/skills/pdf \
          -s .agents/skills/pdf -s .claude/skills/pdf

# Make a local directory visible inside the workspace
repo get -l ~/notes -s ./notes

# Link a folder of a repository that is checked out here; the manifest records
# the repository's origin, so other machines restore it without your local copy
repo get -l ~/src/mono/packages/ui

# Restore every manifest in the current directory
repo get

# Restore every manifest below this directory too
repo get -R
```

### `repo get`

| Option | Meaning |
| --- | --- |
| `-r, --remote <remote>` | Git remote as `<url>[@<branch\|tag\|sha>][/<sub/path>]`. The URL must end in `.git` when a revision or sub path follows. |
| `-l, --local <path>` | With `-r`: the checkout directory itself. Omit it for the shared cache. `.` and `..` are not valid checkout paths; write `./<repo>` explicitly. Without `-r`: the existing local file or directory to link. A path inside a git work tree is recorded as its origin remote plus sub path, so the manifest restores elsewhere. |
| `-s, --symlink <path>` | Create a symlink at this path. Repeatable. |
| `-u, --update` | Fast-forward existing checkouts. Stored in the manifest, so later restores update too. |
| `-m, --manifest <file.repo>` | Manifest file path. It must end in `.repo`; parent directories are created. Paths are relative to the current directory. Default: `./<repo>.repo`. |
| `-R, --recursive` | Replay `.repo` files in subdirectories too. `repo get -R` alone restores the whole tree. |
| `-f, --force` | Replace an existing real file or directory at a symlink path. |

Run `repo get` with no file arguments to replay every manifest in the current directory; `-R` includes subdirectories. Pass `.repo` files to replay only those, or use shell expansion such as `repo get *.repo`.

Global options: `-h/--help`, `-V/--version`, `-v/--verbose`.

## How it works

A `.repo` file is plain text, one `key: value` per line:

```yaml
# Lines starting with "#" are comments.
remote: https://github.com/user/repo.git@main/sub/path
local: ./repo
symlink: ./sub-path
flags: update
```

| Key | Values |
| --- | --- |
| `remote` | `<url>[@<rev>][/<sub/path>]`. Empty or missing means a local-only reference. |
| `local` | A checkout path, relative to the manifest's directory. Absent means the shared cache. For local-only references, the path being linked. |
| `symlink` | A path to create. Repeatable. |
| `flags` | `update` to fast-forward on every replay. |

When a manifest is replayed, `repo`:

1. clones the remote if it is not there yet: into `$REPO_CACHE_ROOT/<host>/<path>` when `local` is absent, or into the given path otherwise. Commit SHAs are checked out detached and are never "updated";
2. fast-forwards existing checkouts if `update` is set (`git pull --ff-only`; a failure is only a warning, so you can work offline);
3. creates each symlink pointing at the checkout, or at the sub path inside it;
4. adds `/<name>` for every workspace-local checkout and symlink to the `.gitignore` next to it (only inside a git work tree, and only if git does not already ignore it).

Details that keep this predictable:

- Relative paths are resolved from the directory of the `.repo` file, so manifests work from any working directory.
- A path given to `-l` without `-r` that lives in a git work tree is recorded with that repository's `origin` URL and its sub path, so the manifest restores on another machine instead of depending on your local copy. Repositories without an `origin` remote, or with an `origin` URL that cannot carry a sub path (it must end in `.git`), stay local-only.
- `~`, `$VAR` and `${VAR}` are expanded from the environment, and nothing else. A `.repo` file cannot run commands, and an unset variable is an error. Paths under `$HOME` are written back as `~/...`; quote a variable (`-l '$DATA_DIR'`) to keep it literal in the manifest.
- If a checkout path already contains a git repository, `repo` succeeds only when one of that repository's remotes matches the manifest's remote; otherwise it fails instead of reusing an unrelated checkout.
- Replays are idempotent. Running `repo get -R` twice changes nothing.
- `repo get -R` skips nested git repositories, so the manifests inside your dependencies are not run.
- Existing files are never overwritten by a symlink unless you pass `-f`.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `REPO_CACHE_ROOT` | `~/.contagxt/repos` | Shared checkout cache |
| `REPO_VERBOSE` | `0` | `1` prints debug output, same as `-v` |

### Security note

Replaying a `.repo` file clones its remote and creates symlinks at the paths it names. Treat `.repo` files from untrusted sources like any other script and read them before you run `repo get` on them.

## License

[MIT](LICENSE)