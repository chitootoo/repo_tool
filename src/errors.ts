export class RepoError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = 1,
  ) {
    super(message);
    this.name = "RepoError";
  }
}

export function die(message: string): never {
  throw new RepoError(message, 1);
}

export function usageError(message: string): never {
  throw new RepoError(message, 2);
}
