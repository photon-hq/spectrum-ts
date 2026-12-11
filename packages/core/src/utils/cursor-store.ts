import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createLogger } from "@photon-ai/otel";
import { errorAttrs } from "./telemetry";

const log = createLogger("spectrum.cursor-store");

/**
 * Persistent key-value store for stream resume cursors across process restarts.
 *
 * Implementations may be synchronous or asynchronous. Return values of `set`
 * and `delete` are ignored so clients like Redis (`Promise<"OK">`,
 * `Promise<number>`) or `Map` can be wired directly without wrapper adapters.
 */
export interface CursorStore {
  delete?(key: string): unknown;
  get(
    key: string
  ): string | null | undefined | Promise<string | null | undefined>;
  set(key: string, cursor: string): unknown;
}

const isRecordObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isEnoent = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === "ENOENT";

const atomicWriteFile = async (
  filePath: string,
  content: string
): Promise<void> => {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

const pathLocks = new Map<string, Promise<void>>();

const withPathLock = async <T>(
  resolvedPath: string,
  work: () => Promise<T>
): Promise<T> => {
  const previous = pathLocks.get(resolvedPath);
  let release: (() => void) | undefined;
  const current = new Promise<void>((done) => {
    release = done;
  });
  const tail = previous
    ? previous.catch(() => undefined).then(() => current)
    : current;
  pathLocks.set(resolvedPath, tail);

  try {
    if (previous) {
      await previous.catch(() => undefined);
    }
    return await work();
  } finally {
    release?.();
    if (pathLocks.get(resolvedPath) === tail) {
      pathLocks.delete(resolvedPath);
    }
  }
};

const readCursorEntries = async (
  filePath: string,
  throwOnReadError = false
): Promise<Map<string, string>> => {
  const entries = new Map<string, string>();
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return entries;
    }
    if (throwOnReadError) {
      throw error;
    }
    log.warn(
      "failed to read cursor store file; starting empty",
      { "spectrum.cursor_store.path": filePath, ...errorAttrs(error) },
      error
    );
    return entries;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    log.warn(
      "cursor store file contains invalid JSON; starting empty",
      { "spectrum.cursor_store.path": filePath, ...errorAttrs(error) },
      error
    );
    return entries;
  }

  if (!isRecordObject(parsed)) {
    log.warn("cursor store file must contain a JSON object; starting empty", {
      "spectrum.cursor_store.path": filePath,
    });
    return entries;
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") {
      entries.set(key, value);
    }
  }
  return entries;
};

/**
 * File-backed `CursorStore` for single-node deployments.
 *
 * Loads lazily once, coalesces bursts of concurrent updates into minimal disk
 * writes, serializes merges per resolved path so multiple stores in one process
 * never clobber each other's keys, and writes atomically via temp-file +
 * `rename` so a crash mid-write cannot corrupt previously persisted cursors.
 */
export const fileCursorStore = (filePath: string): CursorStore => {
  if (filePath.trim().length === 0) {
    throw new Error("fileCursorStore requires a non-empty file path");
  }

  const resolvedPath = resolve(filePath);
  const cursors = new Map<string, string>();
  const pendingSets = new Map<string, string>();
  const pendingDeletes = new Set<string>();
  const keyVersions = new Map<string, number>();
  let loadPromise: Promise<void> | undefined;
  let version = 0;
  let flushedVersion = 0;
  let activeFlush: Promise<void> | undefined;

  const loadFromDisk = async (): Promise<void> => {
    const entries = await readCursorEntries(resolvedPath);
    for (const [key, value] of entries) {
      cursors.set(key, value);
    }
  };

  const ensureLoaded = async (): Promise<void> => {
    if (!loadPromise) {
      loadPromise = loadFromDisk();
    }
    await loadPromise;
  };

  const writeSnapshot = async (): Promise<void> => {
    const target = version;
    const snapSets = new Map(pendingSets);
    const snapDeletes = new Set(pendingDeletes);
    const snapVersions = new Map(keyVersions);

    await withPathLock(resolvedPath, async () => {
      const disk = await readCursorEntries(resolvedPath, true);
      for (const [key, value] of snapSets) {
        disk.set(key, value);
      }
      for (const key of snapDeletes) {
        disk.delete(key);
      }
      const payload = `${JSON.stringify(Object.fromEntries(disk), null, 2)}\n`;
      await atomicWriteFile(resolvedPath, payload);
    });

    for (const key of snapSets.keys()) {
      if (keyVersions.get(key) === snapVersions.get(key)) {
        pendingSets.delete(key);
      }
    }
    for (const key of snapDeletes) {
      if (keyVersions.get(key) === snapVersions.get(key)) {
        pendingDeletes.delete(key);
      }
    }
    flushedVersion = target;
  };

  const flushUntil = async (targetVersion: number): Promise<void> => {
    while (flushedVersion < targetVersion) {
      if (!activeFlush) {
        activeFlush = writeSnapshot().finally(() => {
          activeFlush = undefined;
        });
      }
      await activeFlush;
    }
  };

  return {
    async get(key: string): Promise<string | undefined> {
      await ensureLoaded();
      return cursors.get(key);
    },
    async set(key: string, cursor: string): Promise<void> {
      await ensureLoaded();
      const changed = cursors.get(key) !== cursor;
      if (!changed && flushedVersion >= version) {
        return;
      }
      if (changed) {
        cursors.set(key, cursor);
        version += 1;
        keyVersions.set(key, version);
        pendingSets.set(key, cursor);
        pendingDeletes.delete(key);
      }
      await flushUntil(version);
    },
    async delete(key: string): Promise<void> {
      await ensureLoaded();
      const existed = cursors.delete(key);
      if (!existed && flushedVersion >= version) {
        return;
      }
      if (existed) {
        version += 1;
        keyVersions.set(key, version);
        pendingDeletes.add(key);
        pendingSets.delete(key);
      }
      await flushUntil(version);
    },
  };
};
