import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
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

/**
 * File-backed `CursorStore` for single-node deployments.
 *
 * Loads lazily once, coalesces bursts of concurrent updates into minimal disk
 * writes, and writes atomically via temp-file + `rename` so a crash mid-write
 * cannot corrupt previously persisted cursors.
 */
export const fileCursorStore = (filePath: string): CursorStore => {
  if (filePath.trim().length === 0) {
    throw new Error("fileCursorStore requires a non-empty file path");
  }

  const cursors = new Map<string, string>();
  let loadPromise: Promise<void> | undefined;
  let version = 0;
  let flushedVersion = 0;
  let activeFlush: Promise<void> | undefined;

  const loadFromDisk = async (): Promise<void> => {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if (isEnoent(error)) {
        return;
      }
      log.warn(
        "failed to read cursor store file; starting empty",
        { "spectrum.cursor_store.path": filePath, ...errorAttrs(error) },
        error
      );
      return;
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
      return;
    }

    if (!isRecordObject(parsed)) {
      log.warn("cursor store file must contain a JSON object; starting empty", {
        "spectrum.cursor_store.path": filePath,
      });
      return;
    }

    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        cursors.set(key, value);
      }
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
    const payload = `${JSON.stringify(Object.fromEntries(cursors), null, 2)}\n`;
    await atomicWriteFile(filePath, payload);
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
      }
      await flushUntil(version);
    },
  };
};
