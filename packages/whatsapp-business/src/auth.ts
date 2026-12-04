import {
  createClient,
  type SubscribeOptions,
  TypedEventStream,
  type WhatsAppClient,
  type WhatsAppEvent,
} from "@photon-ai/whatsapp-business";
import { cloud, stream } from "@spectrum-ts/core";
import {
  createLogger,
  createTokenRenewal,
  errorAttrs,
} from "@spectrum-ts/core/authoring";
import {
  clearLineObservers,
  notifyLineAttached,
  notifyLineDetached,
  setLineId,
} from "./lines";

const streamLog = createLogger("spectrum.whatsapp.stream");
const authLog = createLogger("spectrum.whatsapp.auth");

const RESUBSCRIBE_BACKOFF_MS = 500;

const lineAttrs = (phoneNumberId: string) => ({
  "spectrum.whatsapp.line": phoneNumberId,
});

const ignoreCleanupError = () => undefined;

interface CloudAuth {
  dispose: () => Promise<void>;
}

interface LineSubscription {
  close: () => void;
  swap: () => void;
}

interface LineState {
  current: WhatsAppClient;
  subscriptions: Set<LineSubscription>;
}

const closeLine = async (state: LineState): Promise<void> => {
  for (const sub of state.subscriptions) {
    sub.close();
  }
  await state.current.close();
};

const cloudAuthState = new WeakMap<WhatsAppClient[], CloudAuth>();

// `@photon-ai/whatsapp-business` 0.1.x does not accept a token callback, so we
// recreate the underlying client before each RPC when the token is near expiry,
// and transparently re-subscribe long-lived event streams across swaps.
export async function createCloudClients(
  projectId: string,
  projectSecret: string,
  signal?: AbortSignal
): Promise<WhatsAppClient[]> {
  let tokenData = await cloud.issueWhatsappBusinessTokens(
    projectId,
    projectSecret,
    signal
  );

  const lines = new Map<string, LineState>();
  // This array object is never replaced — only `push`/`splice`. Callers read it
  // live, and the cloud-auth state is keyed by its identity.
  const clients: WhatsAppClient[] = [];
  // phoneNumberId -> the public proxy, so a refresh can tell an existing line
  // from a newly provisioned one.
  const records = new Map<string, WhatsAppClient>();
  // Removed lines still belong to this instance until their cleanup settles.
  const retirements = new Set<Promise<void>>();
  const retirementErrors: unknown[] = [];

  const buildRawClient = (phoneNumberId: string): WhatsAppClient => {
    const accessToken = tokenData.auth[phoneNumberId];
    if (!accessToken) {
      throw new Error(
        `WhatsApp Business line ${phoneNumberId} missing from token response`
      );
    }
    return createClient({ accessToken, appSecret: "", phoneNumberId });
  };

  const attachLine = (phoneNumberId: string): void => {
    const state: LineState = {
      current: buildRawClient(phoneNumberId),
      subscriptions: new Set(),
    };
    lines.set(phoneNumberId, state);
    const proxy = buildClientProxy(state, renewal.refreshIfNeeded);
    setLineId(proxy, phoneNumberId);
    records.set(phoneNumberId, proxy);
    clients.push(proxy);
    // Synchronous, and adjacent to the push, so an observer can never see a
    // half-applied array.
    notifyLineAttached(clients, proxy);
  };

  // Detach the stream before closing the line: the proxy's close tears down its
  // subscriptions and underlying client. Never awaited by the refresh — a
  // wedged close must not stall token renewal.
  const retire = async (proxy: WhatsAppClient): Promise<void> => {
    await Promise.allSettled(notifyLineDetached(clients, proxy));
    await proxy.close();
  };

  const removeMissing = (auth: Record<string, string>): number => {
    let removed = 0;
    for (const [phoneNumberId, proxy] of records) {
      if (auth[phoneNumberId]) {
        continue;
      }
      records.delete(phoneNumberId);
      lines.delete(phoneNumberId);
      const index = clients.indexOf(proxy);
      if (index >= 0) {
        clients.splice(index, 1);
      }
      removed += 1;
      const retirement = retire(proxy)
        .catch((error: unknown) => {
          retirementErrors.push(error);
          authLog.warn(
            "failed to retire whatsapp line",
            { ...lineAttrs(phoneNumberId), ...errorAttrs(error) },
            error instanceof Error ? error : undefined
          );
        })
        .finally(() => retirements.delete(retirement));
      retirements.add(retirement);
    }
    return removed;
  };

  /**
   * Brings the client set in line with the token payload, which is the only
   * line inventory the cloud exposes: keys present but untracked are newly
   * provisioned, tracked keys that vanished were deprovisioned.
   *
   * An empty payload means the project has no lines, not that the response is
   * suspect — keeping entries the payload no longer covers would leave the
   * client routing through lines whose tokens have stopped being refreshed. A
   * genuinely malformed payload (no `auth` at all) throws instead, which the
   * caller contains before any line is removed.
   */
  const reconcile = (auth: Record<string, string>): void => {
    const next = Object.keys(auth);
    const removed = removeMissing(auth);
    let added = 0;
    for (const phoneNumberId of next) {
      const existing = records.get(phoneNumberId);
      if (existing) {
        // Re-assert the subscription rather than assuming it survived. The
        // stream layer drops a line whose stream died, and attaching is
        // idempotent, so this is what revives it — otherwise a dropped line
        // would stay dark for the life of the process.
        notifyLineAttached(clients, existing);
        continue;
      }
      attachLine(phoneNumberId);
      added += 1;
    }
    if (added > 0 || removed > 0) {
      authLog.info("whatsapp lines reconciled", {
        "spectrum.whatsapp.lines.added": added,
        "spectrum.whatsapp.lines.removed": removed,
        "spectrum.whatsapp.lines.total": clients.length,
      });
    }
  };

  const refreshTokens = async (refreshSignal?: AbortSignal): Promise<void> => {
    tokenData = await cloud.issueWhatsappBusinessTokens(
      projectId,
      projectSecret,
      refreshSignal
    );

    for (const [phoneNumberId, state] of lines) {
      refreshSignal?.throwIfAborted();
      if (!tokenData.auth[phoneNumberId]) {
        continue;
      }
      const old = state.current;
      state.current = buildRawClient(phoneNumberId);
      for (const sub of state.subscriptions) {
        sub.swap();
      }
      await old.close().catch((error: unknown) => {
        retirementErrors.push(error);
      });
    }

    refreshSignal?.throwIfAborted();
    try {
      reconcile(tokenData.auth);
    } catch (error) {
      // Rejecting here would leave the renewal's expiry unadvanced, and
      // `refreshIfNeeded` runs before every RPC, so every call on every line
      // would then re-enter the refresh. Reconcile failures stay contained.
      authLog.error(
        "whatsapp line reconcile failed",
        errorAttrs(error),
        error instanceof Error ? error : undefined
      );
    }
  };

  const renewal = createTokenRenewal({
    expiresInSeconds: () => tokenData.expiresIn,
    name: "whatsapp",
    refresh: refreshTokens,
  });

  cloudAuthState.set(clients, {
    dispose: async () => {
      await renewal.dispose();
      const results = await Promise.allSettled([
        ...retirements,
        ...Array.from(lines.values(), closeLine),
      ]);
      lines.clear();
      const errors: unknown[] = [
        ...retirementErrors,
        ...results
          .filter((result) => result.status === "rejected")
          .map((result) => result.reason),
      ];
      if (errors.length > 0) {
        throw new AggregateError(errors, "WhatsApp client cleanup failed");
      }
    },
  });

  try {
    // Register cleanup before constructing any line so partial builds are owned.
    reconcile(tokenData.auth);
    return clients;
  } catch (error) {
    try {
      await disposeCloudAuth(clients);
    } catch (cleanupError) {
      throw Object.assign(
        new AggregateError([cleanupError], "Spectrum startup cleanup failed", {
          cause: error,
        }),
        { name: "SpectrumStartupCleanupError" }
      );
    }
    throw error;
  }
}

export async function disposeCloudAuth(
  clients: WhatsAppClient[]
): Promise<void> {
  clearLineObservers(clients);
  const auth = cloudAuthState.get(clients);
  if (auth) {
    await auth.dispose();
    cloudAuthState.delete(clients);
    return;
  }
  const results = await Promise.allSettled(
    clients.map(async (client) => await client.close())
  );
  const errors: unknown[] = results
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (errors.length > 0) {
    throw new AggregateError(errors, "WhatsApp client cleanup failed");
  }
}

const buildClientProxy = (
  state: LineState,
  refresh: () => Promise<void>
): WhatsAppClient => {
  const forwarder = <T extends object>(pick: (c: WhatsAppClient) => T): T =>
    new Proxy({} as T, {
      get:
        (_, prop: string | symbol) =>
        async (...args: unknown[]) => {
          await refresh();
          const target = pick(state.current) as Record<
            string | symbol,
            unknown
          >;
          const fn = target[prop] as (...a: unknown[]) => unknown;
          return Reflect.apply(fn, pick(state.current), args);
        },
    });

  const events = {
    fetchMissed: async (
      opts: Parameters<WhatsAppClient["events"]["fetchMissed"]>[0]
    ) => {
      await refresh();
      return state.current.events.fetchMissed(opts);
    },
    subscribe: (options?: SubscribeOptions) =>
      resubscribableStream(state, options),
  } as unknown as WhatsAppClient["events"];

  return {
    events,
    media: forwarder((c) => c.media),
    messages: forwarder((c) => c.messages),
    close: () => closeLine(state),
    [Symbol.asyncDispose]: () => closeLine(state),
  };
};

interface ResubscribeContext {
  emit: (event: WhatsAppEvent) => Promise<void>;
  getCurrent: () => WhatsAppClient;
  getCursor: () => string | undefined;
  isClosed: () => boolean;
  options?: SubscribeOptions;
  setActive: (stream: TypedEventStream<WhatsAppEvent> | undefined) => void;
  setCursor: (cursor: string) => void;
  swapVersion: () => number;
  waitForSwap: (version: number) => Promise<void>;
}

type PumpResult = "closed" | "ended" | "error" | "swap";

type NextResult =
  | { type: "next"; result: IteratorResult<WhatsAppEvent> }
  | { type: "error"; error: unknown };

const settleNext = (
  next: Promise<IteratorResult<WhatsAppEvent>>
): Promise<NextResult> =>
  next.then(
    (result) => ({ type: "next", result }),
    (error) => ({ type: "error", error })
  );

const closeStream = (stream: TypedEventStream<WhatsAppEvent>): void => {
  stream.close().catch(ignoreCleanupError);
};

const returnIterator = (iterator: AsyncIterator<WhatsAppEvent>): void => {
  iterator.return?.(undefined).catch(ignoreCleanupError);
};

const subscribeOptionsFor = (
  ctx: ResubscribeContext
): SubscribeOptions | undefined => {
  const cursor = ctx.getCursor();
  return cursor === undefined ? ctx.options : { ...ctx.options, cursor };
};

type CatchUpResult =
  | { type: "ok"; seenCursors: Set<string> }
  | { type: "swap" };

const emitWithCursor = async (
  ctx: ResubscribeContext,
  event: WhatsAppEvent
): Promise<void> => {
  await ctx.emit(event);
  if (typeof event.cursor === "string" && event.cursor.length > 0) {
    ctx.setCursor(event.cursor);
  }
};

const fetchMissedOrSwap = async (
  ctx: ResubscribeContext,
  client: WhatsAppClient,
  cursor: string,
  swapVersion: number
): Promise<
  | { type: "events"; events: readonly WhatsAppEvent[] }
  | { type: "error"; error: unknown }
  | { type: "swap" }
> => {
  if (ctx.isClosed() || ctx.swapVersion() !== swapVersion) {
    return { type: "swap" };
  }
  const missedPromise = Promise.resolve()
    .then(() => client.events.fetchMissed({ cursor }))
    .then(
      (result) => ({ type: "events" as const, events: result.events }),
      (error: unknown) => ({ type: "error" as const, error })
    );
  return await Promise.race([
    missedPromise,
    ctx.waitForSwap(swapVersion).then(() => ({ type: "swap" as const })),
  ]);
};

// `@photon-ai/whatsapp-business`'s `events.subscribe({ cursor })` skips
// `gapFill` on its first connect (`isFirstConnect === true`), so opening a
// fresh subscription after a token-refresh swap or error reconnect will NOT
// replay events that arrived during the swap window unless we explicitly call
// `fetchMissed` after opening the live stream. Opening live first and deduping
// overlapping cursors avoids both gaps and duplicates.
const catchUpMissed = async (
  ctx: ResubscribeContext,
  client: WhatsAppClient,
  cursor: string | undefined,
  swapVersion: number
): Promise<CatchUpResult> => {
  const seenCursors = new Set<string>();
  if (cursor === undefined) {
    return { type: "ok", seenCursors };
  }
  const fetched = await fetchMissedOrSwap(ctx, client, cursor, swapVersion);
  if (fetched.type === "swap") {
    return { type: "swap" };
  }
  if (fetched.type === "error") {
    streamLog.warn(
      "whatsapp missed-event catch-up failed; resuming live stream",
      errorAttrs(fetched.error),
      fetched.error
    );
    return { type: "ok", seenCursors };
  }
  for (const event of fetched.events) {
    if (ctx.isClosed() || ctx.swapVersion() !== swapVersion) {
      return { type: "swap" };
    }
    await emitWithCursor(ctx, event);
    if (typeof event.cursor === "string" && event.cursor.length > 0) {
      seenCursors.add(event.cursor);
    }
  }
  return { type: "ok", seenCursors };
};

const nextLiveResult = (
  ctx: ResubscribeContext,
  nextPromise: Promise<NextResult>,
  swapVersion: number
): Promise<NextResult | { type: "swap" }> =>
  ctx.swapVersion() === swapVersion
    ? Promise.race([
        nextPromise,
        ctx.waitForSwap(swapVersion).then(() => ({ type: "swap" as const })),
      ])
    : Promise.resolve({ type: "swap" as const });

const closeAndSwapResult = (
  ctx: ResubscribeContext,
  sub: TypedEventStream<WhatsAppEvent>,
  iterator: AsyncIterator<WhatsAppEvent>
): PumpResult => {
  closeStream(sub);
  returnIterator(iterator);
  return ctx.isClosed() ? "closed" : "swap";
};

const isDuplicateCursor = (
  seenCursors: Set<string>,
  event: WhatsAppEvent
): boolean =>
  typeof event.cursor === "string" &&
  event.cursor.length > 0 &&
  seenCursors.delete(event.cursor);

const pumpLiveLoop = async (
  ctx: ResubscribeContext,
  sub: TypedEventStream<WhatsAppEvent>,
  iterator: AsyncIterator<WhatsAppEvent>,
  swapVersion: number,
  seenCursors: Set<string>,
  firstLive: Promise<NextResult>
): Promise<PumpResult> => {
  let pendingLive: Promise<NextResult> | undefined = firstLive;
  while (!ctx.isClosed()) {
    const nextPromise = pendingLive ?? settleNext(iterator.next());
    pendingLive = undefined;
    const result = await nextLiveResult(ctx, nextPromise, swapVersion);

    if (result.type === "swap") {
      return closeAndSwapResult(ctx, sub, iterator);
    }

    if (result.type === "error") {
      throw result.error;
    }

    if (result.result.done) {
      closeStream(sub);
      return ctx.isClosed() ? "closed" : "ended";
    }

    if (isDuplicateCursor(seenCursors, result.result.value)) {
      continue;
    }
    await emitWithCursor(ctx, result.result.value);
  }
  return "closed";
};

const pumpOnce = async (ctx: ResubscribeContext): Promise<PumpResult> => {
  const client = ctx.getCurrent();
  const resumeCursor = ctx.getCursor();
  const sub = client.events.subscribe(subscribeOptionsFor(ctx));
  const iterator = sub[Symbol.asyncIterator]();
  const swapVersion = ctx.swapVersion();
  ctx.setActive(sub);
  try {
    // Prime the first `iterator.next()` BEFORE `fetchMissed` so the underlying
    // async-generator gRPC subscription (`subscribeEvents({})`) actually starts
    // before the catch-up query runs — eliminating any gap between catch-up and
    // live streaming. `settleNext` absorbs rejections if swap/close aborts first.
    const firstLive = settleNext(iterator.next());
    const catchUp = await catchUpMissed(ctx, client, resumeCursor, swapVersion);
    if (catchUp.type === "swap") {
      return closeAndSwapResult(ctx, sub, iterator);
    }
    return await pumpLiveLoop(
      ctx,
      sub,
      iterator,
      swapVersion,
      catchUp.seenCursors,
      firstLive
    );
  } catch (error) {
    closeStream(sub);
    returnIterator(iterator);
    streamLog.warn(
      "whatsapp event stream interrupted; resubscribing",
      {
        "spectrum.whatsapp.resubscribe_in_ms": RESUBSCRIBE_BACKOFF_MS,
        ...errorAttrs(error),
      },
      error
    );
    return ctx.isClosed() ? "closed" : "error";
  } finally {
    ctx.setActive(undefined);
  }
};

// Returns a TypedEventStream that stays open across client swaps: on swap we
// close the underlying subscription, open a fresh live subscription on
// `state.current`, replay missed events via `fetchMissed` from the latest seen
// cursor, and dedupe any overlapping live events by cursor.
const resubscribableStream = (
  state: LineState,
  options?: SubscribeOptions
): TypedEventStream<WhatsAppEvent> => {
  let closed = false;
  let active: TypedEventStream<WhatsAppEvent> | undefined;
  let lastCursor = options?.cursor;
  let swapVersion = 0;
  let wakeSwap: (() => void) | undefined;

  const wake = () => {
    wakeSwap?.();
    wakeSwap = undefined;
  };

  const requestResubscribe = () => {
    swapVersion += 1;
    wake();
    active?.close().catch(ignoreCleanupError);
  };

  const source = stream<WhatsAppEvent>((emit, end) => {
    const ctx: ResubscribeContext = {
      emit,
      getCurrent: () => state.current,
      getCursor: () => lastCursor,
      isClosed: () => closed,
      options,
      setActive: (s) => {
        active = s;
      },
      setCursor: (cursor) => {
        lastCursor = cursor;
      },
      swapVersion: () => swapVersion,
      waitForSwap: (version) => {
        if (closed || swapVersion !== version) {
          return Promise.resolve();
        }
        return new Promise((resolve) => {
          wakeSwap = resolve;
        });
      },
    };
    const pump = (async () => {
      while (!closed) {
        const result = await pumpOnce(ctx);
        if (!closed && result !== "swap") {
          await new Promise((r) => setTimeout(r, RESUBSCRIBE_BACKOFF_MS));
        }
      }
      end();
    })();

    return async () => {
      closed = true;
      wake();
      active?.close().catch(ignoreCleanupError);
      active = undefined;
      state.subscriptions.delete(subscription);
      await pump;
    };
  });

  const subscription: LineSubscription = {
    close: () => {
      closed = true;
      wake();
      active?.close().catch(ignoreCleanupError);
    },
    swap: () => {
      // Force the worker loop to start a fresh RPC against state.current even
      // if the SDK iterator is stuck waiting for its old stream to finish.
      requestResubscribe();
    },
  };
  state.subscriptions.add(subscription);

  return new TypedEventStream<WhatsAppEvent>(source, async () => {
    closed = true;
    wake();
    active?.close().catch(ignoreCleanupError);
    state.subscriptions.delete(subscription);
    await source.close();
  });
};
