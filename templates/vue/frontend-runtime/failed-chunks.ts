const failedChunks = new WeakSet<Error>();

/**
 * Remembers the error of every file of the build the browser could not load,
 * which Vite announces before the `import()` rejects with it.
 */
export function recordFailedChunks(): void {
  window.addEventListener("vite:preloadError", ({ payload }) => {
    failedChunks.add(payload);
  });
}

/** Whether `error` says that a file of the build could not be loaded. */
export function isFailedChunk(error: unknown): error is Error {
  return error instanceof Error && failedChunks.has(error);
}
