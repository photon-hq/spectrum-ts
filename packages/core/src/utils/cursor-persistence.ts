import type { LogAttrs, PhotonLogger } from "@photon-ai/otel";
import type { CursorStore } from "./cursor-store";
import { errorAttrs } from "./telemetry";

const CURSOR_FLUSH_TIMEOUT_MS = 5000;
const CURSOR_LOAD_TIMEOUT_MS = 5000;
const CURSOR_PERSIST_INTERVAL_MS = 250;

export interface CursorIdleControl {
  /**
   * Advances this stream's cursor when it is live, connected, and idle (for
   * example, so a quiet sibling stream sharing a server-wide sequence space
   * stays near the live head instead of scanning days of history on restart).
   * Ignored whenever the stream is closed, disconnected, catching up, or
   * processing an item.
   */
  advanceIdleCursor: (cursor: string) => void;
}

export interface CursorPersistenceOptions {
  /**
   * Max wait for the final cursor flush during `close()`. Defaults to 5000ms
   * so an unreachable store cannot hang shutdown.
   */
  flushTimeoutMs?: number;
  /**
   * Validates a persisted cursor read from `store` before passing it to
   * `fetchMissed`. Defaults to accepting any non-empty string. Invalid values
   * are logged and ignored so corrupted store entries fall back to live.
   */
  isValidCursor?: (cursor: string) => boolean;
  /** Stable key within `store` for this stream's cursor. */
  key: string;
  /**
   * Max wait for the initial `store.get(key)` load on startup. Defaults to
   * 5000ms so an unreachable store falls back to live instead of stalling
   * stream startup.
   */
  loadTimeoutMs?: number;
  /**
   * Called whenever this stream advances to a new cursor after event or
   * catch-up completion delivery. Errors are ignored.
   */
  onAdvance?: (cursor: string) => void;
  /**
   * Called when the stream transitions between healthy live-idle state and
   * busy/catch-up/disconnected state, providing a safe `advanceIdleCursor`
   * handle for cross-stream watermark coordination.
   */
  onIdleState?: (idle: boolean, control: CursorIdleControl) => void;
  /**
   * Minimum interval between consecutive background `store.set()` writes during
   * high-traffic bursts (leading + trailing). Defaults to 250ms. The first
   * write after idle runs immediately; `close()` and cursor deletions always
   * flush immediately.
   */
  persistIntervalMs?: number;
  /** Durable store used to load, persist, and clear this stream's cursor. */
  store: CursorStore;
}

type PendingOp =
  | { kind: "none" }
  | { cursor: string; kind: "set" }
  | { kind: "delete" };

const LOAD_CANCELLED = Symbol("cursor-load-cancelled");

const isNonEmptyCursor = (cursor: string): boolean => cursor.trim().length > 0;

const ignoreCleanupError = () => undefined;

const awaitWithTimeout = async (
  work: Promise<void>,
  timeoutMs: number,
  onTimeout: () => Error
): Promise<void> => {
  work.catch(ignoreCleanupError);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(onTimeout()), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};

interface CursorPersistenceContext {
  label: string | undefined;
  log: PhotonLogger;
  streamId: string;
}

interface CursorPersistenceController {
  cancelLoad: () => void;
  clear: () => void;
  flush: (latestCursor: string | undefined) => Promise<void>;
  load: () => Promise<string | undefined>;
  save: (cursor: string) => void;
}

/**
 * Serialized, throttled, timeout-bounded persistence controller for one
 * `resumableOrderedStream`. Keeps `set` and `delete` strictly ordered so an
 * in-flight write can never resurrect a rejected cursor, coalesces high-traffic
 * bursts to protect external stores, and flushes cleanly on `close()`.
 */
export const createCursorPersistence = (
  config: CursorPersistenceOptions,
  ctx: CursorPersistenceContext
): CursorPersistenceController => {
  const loadTimeoutMs = config.loadTimeoutMs ?? CURSOR_LOAD_TIMEOUT_MS;
  const flushTimeoutMs = config.flushTimeoutMs ?? CURSOR_FLUSH_TIMEOUT_MS;
  const persistIntervalMs = Math.max(
    0,
    config.persistIntervalMs ?? CURSOR_PERSIST_INTERVAL_MS
  );
  const isValidCursor = config.isValidCursor ?? isNonEmptyCursor;

  const baseAttrs = (extra?: LogAttrs): LogAttrs => ({
    "spectrum.stream.id": ctx.streamId,
    "spectrum.stream.label": ctx.label,
    "spectrum.stream.cursor_key": config.key,
    ...extra,
  });

  let activeWork: Promise<void> | undefined;
  let cancelPendingLoad: (() => void) | undefined;
  let closed = false;
  let desiredOp: PendingOp = { kind: "none" };
  let lastPersistAt = Number.NEGATIVE_INFINITY;
  let persistedCursor: string | undefined;
  let throttleTimer: ReturnType<typeof setTimeout> | undefined;

  const clearThrottle = (): void => {
    if (throttleTimer) {
      clearTimeout(throttleTimer);
      throttleTimer = undefined;
    }
  };

  const executeSet = async (cursor: string): Promise<void> => {
    if (cursor === persistedCursor) {
      return;
    }
    try {
      await Promise.resolve(config.store.set(config.key, cursor));
      persistedCursor = cursor;
    } catch (error) {
      ctx.log.warn(
        "cursor persistence save failed",
        baseAttrs({ "spectrum.stream.cursor": cursor, ...errorAttrs(error) }),
        error
      );
    } finally {
      lastPersistAt = performance.now();
    }
  };

  const executeDelete = async (): Promise<void> => {
    try {
      await Promise.resolve(config.store.delete?.(config.key));
      persistedCursor = undefined;
    } catch (error) {
      ctx.log.warn(
        "cursor persistence delete failed",
        baseAttrs(errorAttrs(error)),
        error
      );
    }
  };

  const deferIfThrottled = (): boolean => {
    if (closed || persistIntervalMs <= 0) {
      return false;
    }
    const waitMs = persistIntervalMs - (performance.now() - lastPersistAt);
    if (waitMs <= 0) {
      return false;
    }
    if (!throttleTimer) {
      throttleTimer = setTimeout(() => {
        throttleTimer = undefined;
        pump();
      }, waitMs);
      throttleTimer.unref?.();
    }
    return true;
  };

  const runLoop = async (): Promise<void> => {
    while (desiredOp.kind !== "none") {
      const op = desiredOp;
      if (op.kind === "set" && deferIfThrottled()) {
        return;
      }
      desiredOp = { kind: "none" };
      if (op.kind === "set") {
        await executeSet(op.cursor);
      } else {
        await executeDelete();
      }
    }
  };

  const pump = (): void => {
    if (activeWork) {
      return;
    }
    activeWork = runLoop().finally(() => {
      activeWork = undefined;
      if (desiredOp.kind !== "none" && !throttleTimer) {
        pump();
      }
    });
  };

  const raceLoad = async (): Promise<
    string | null | undefined | typeof LOAD_CANCELLED
  > => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const loadWork = Promise.resolve().then(() =>
        config.store.get(config.key)
      );
      // Swallow late rejections if timeout or cancelLoad settles first.
      loadWork.catch(ignoreCleanupError);

      return await Promise.race<
        string | null | undefined | typeof LOAD_CANCELLED
      >([
        loadWork,
        new Promise<typeof LOAD_CANCELLED>((resolve) => {
          cancelPendingLoad = () => resolve(LOAD_CANCELLED);
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `cursor store load did not settle within ${loadTimeoutMs}ms`
                )
              ),
            loadTimeoutMs
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      cancelPendingLoad = undefined;
    }
  };

  return {
    async load(): Promise<string | undefined> {
      if (closed) {
        return;
      }
      try {
        const loaded = await raceLoad();
        if (closed || loaded === LOAD_CANCELLED || loaded == null) {
          return;
        }
        if (typeof loaded !== "string" || !isValidCursor(loaded)) {
          ctx.log.warn(
            "ignoring invalid persisted cursor; starting live",
            baseAttrs()
          );
          return;
        }
        persistedCursor = loaded;
        return loaded;
      } catch (error) {
        if (closed) {
          return;
        }
        ctx.log.warn(
          "failed to load persisted cursor; starting live",
          baseAttrs(errorAttrs(error)),
          error
        );
        return;
      }
    },

    save(cursor: string): void {
      if (cursor === persistedCursor && desiredOp.kind === "none") {
        return;
      }
      desiredOp = { kind: "set", cursor };
      if (!throttleTimer) {
        pump();
      }
    },

    clear(): void {
      clearThrottle();
      persistedCursor = undefined;
      desiredOp = { kind: "delete" };
      pump();
    },

    cancelLoad(): void {
      closed = true;
      clearThrottle();
      cancelPendingLoad?.();
    },

    async flush(latestCursor: string | undefined): Promise<void> {
      closed = true;
      clearThrottle();
      if (
        latestCursor !== undefined &&
        latestCursor !== persistedCursor &&
        desiredOp.kind === "none"
      ) {
        desiredOp = { kind: "set", cursor: latestCursor };
      }
      if (desiredOp.kind !== "none") {
        pump();
      }
      if (!activeWork) {
        return;
      }
      try {
        await awaitWithTimeout(
          activeWork,
          flushTimeoutMs,
          () =>
            new Error(
              `cursor persistence flush did not settle within ${flushTimeoutMs}ms`
            )
        );
      } catch (error) {
        ctx.log.warn(
          "cursor persistence flush failed during close",
          baseAttrs({
            "spectrum.stream.cursor": latestCursor,
            ...errorAttrs(error),
          }),
          error
        );
      }
    },
  };
};
