---
name: repo
description: 使用 repo CLI 通过 .repo 清单把外部 git 仓库、仓库子目录或本地目录链接进项目。仓库里存在 .repo 文件，或需要新增、恢复依赖链接时使用。
---

# repo

`.repo` 是唯一需要提交的记录；checkout 和 symlink 都通过 `repo get` 重建。

## 常用命令

| 目的 | 命令 |
| --- | --- |
| 恢复当前目录所有引用 | `repo get` |
| 递归恢复 | `repo get -R` |
| 只恢复指定清单 | `repo get path/to/x.repo` |
| 新增远程引用（默认装入共享缓存） | `repo get -r https://host/repo.git` |
| 检出到指定目录 | `repo get -r https://host/repo.git -l ./repo` |
| 指定清单路径 | `repo get -r https://host/repo.git -l ./repo -m ./custom.repo` |
| 固定分支、标签或提交 | `repo get -r https://host/repo.git@v1.2.0` |
| 只链接仓库子目录 | `repo get -r https://host/repo.git/sub/dir -s ./dir` |
| 新增本地目录引用 | `repo get -l ~/notes -s ./notes` |

## 规则

- 添加引用后提交 `.repo` 和对应的 `.gitignore`；不要提交 checkout 或 symlink。
- 用 `-s <path>` 指定链接位置，可重复且必须给路径；子目录引用通常要加 `-s`。
- `repo get -r` 默认把 checkout 放到共享缓存；要放在工作区需显式给 `-l <path>`，`-l` 就是 checkout 目标目录本身。不要写 `-l .`，要写 `-l ./<repo>`。
- `-m <file.repo>` 指定清单路径，必须带 `.repo`，允许带目录；默认 `./<repo>.repo`。
- `.repo` 里只写具体路径：没有 `local` 就是共享缓存；不再支持 `:global` / `:auto`。
- 若 checkout 目录已有 git 仓库，只有它的 remote 与清单 remote 相同时才能复用，否则失败。
- 需要更新 checkout 时加 `-u`，或让清单包含 `flags: update`。
- 修改清单里的 URL、分支、标签或提交后，已有 checkout 不会自动切换；需先删除该 checkout 再重新 `get`。
- 需要可复现构建时固定 `@<sha>`。
- 路径相对 `.repo` 所在目录；只展开 `~`、`$VAR`、`${VAR}`，不会执行 shell 命令。
- `-f` 可能替换真实文件或目录，只在用户明确要求时使用；不要用 `.`、`..` 或根目录作为 checkout/链接目标。
- 不支持 Windows。

完整说明见 [README.md](README.md)。