// Public library entry for programs that want to read, write, or apply refs
// without going through the CLI. The CLI entry stays in `index.ts`.
export {
  type AddRepoOptions,
  type AddRepoResult,
  addRepo,
  type LocalRepo,
  resolveLocalRepo,
} from "./add.js";
export { RepoError } from "./errors.js";
export type { Reporter, Session } from "./io.js";
export { HOMEPAGE, type RepoManifest, readRepo, VERSION, writeRepo } from "./manifest.js";
export { expandPath, homeDir, recordPath } from "./paths.js";
export { applyRepo, replayRepo } from "./replay.js";
