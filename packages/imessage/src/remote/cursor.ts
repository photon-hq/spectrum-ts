import type { CursorStore } from "@spectrum-ts/core";
import type {
  CursorIdleControl,
  CursorPersistenceOptions,
} from "@spectrum-ts/core/authoring";
import type { IMessageCursorGapHandler, IMessageHeartbeat } from "../types";

export interface IMessageCursorOptions {
  cursorStore?: CursorStore;
  onCursorGap?: IMessageCursorGapHandler;
}

interface CursorStreamContext {
  cursorStore: CursorStore | undefined;
  lineId: string;
  onCursorGap: IMessageCursorGapHandler | undefined;
  phone: string;
  projectId: string | undefined;
  watermark: LineWatermark | undefined;
}

// Strict positive decimal integer: rejects "0", whitespace ("   " coerces to 0
// under Number()), hex/scientific notation, and values past MAX_SAFE_INTEGER.
// CatchUpEvents(0) replays the full retained event log, so "0" is never a valid
// resume cursor.
const POSITIVE_INTEGER_CURSOR = /^[1-9]\d*$/;

// Cross-stream skew safety window before a quiet sibling stream (polls or
// groups) adopts an observed sequence from a busy sibling (messages). Long
// enough to cover cross-pod/TCP delivery skew while keeping quiet streams near
// the live head so restarts never scan days of unrelated message traffic.
export const IDLE_WATERMARK_LAG_MS = 10_000;

export const toResumeAfter = (
  cursor: string | undefined
): number | undefined => {
  if (!(cursor && POSITIVE_INTEGER_CURSOR.test(cursor))) {
    return;
  }
  const sequence = Number(cursor);
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : undefined;
};

const isValidIMessageCursor = (cursor: string): boolean =>
  toResumeAfter(cursor) !== undefined;

const cursorKey = (
  kind: IMessageHeartbeat["stream"],
  context: Pick<CursorStreamContext, "lineId" | "projectId">
): string =>
  context.projectId
    ? `imessage:${context.projectId}:${context.lineId}:${kind}`
    : `imessage:${context.lineId}:${kind}`;

export const cursorStreamOptions = (
  kind: IMessageHeartbeat["stream"],
  context: CursorStreamContext
): {
  cursor: CursorPersistenceOptions | undefined;
  onCursorRejected: ((cursor: string, error: unknown) => unknown) | undefined;
} => {
  const key = cursorKey(kind, context);
  const watermark = context.watermark;
  const cursor: CursorPersistenceOptions | undefined = context.cursorStore
    ? {
        isValidCursor: isValidIMessageCursor,
        key,
        onAdvance: watermark
          ? (value) => watermark.noteAdvance(kind, value)
          : undefined,
        onIdleState: watermark
          ? (idle, control) => watermark.setIdle(kind, idle, control)
          : undefined,
        store: context.cursorStore,
      }
    : undefined;
  const onCursorGap = context.onCursorGap;
  const onCursorRejected = onCursorGap
    ? (rejectedCursor: string, error: unknown) =>
        onCursorGap({
          cursor: rejectedCursor,
          error,
          key,
          lineId: context.lineId,
          phone: context.phone,
          projectId: context.projectId,
          provider: "imessage",
          stream: kind,
        })
    : undefined;
  return { cursor, onCursorRejected };
};

// ---------------------------------------------------------------------------
// Per-line idle sibling watermark
// ---------------------------------------------------------------------------

interface WatermarkSlot {
  control: CursorIdleControl | undefined;
  idle: boolean;
  lastSeq: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Coordinates safe idle watermarks across sibling streams (`messages`, `polls`,
 * `groups`) that share one server-wide sequence log on a single line.
 *
 * When a busy stream advances to sequence `S`, any sibling that stays
 * continuously connected, healthy, and idle for `IDLE_WATERMARK_LAG_MS` adopts
 * `S` (the snapshot observed earlier, not newer sequences). That prevents quiet
 * streams from lagging days behind and triggering giant catch-up scans on
 * restart, without risking cross-stream delivery skew.
 */
export const createLineWatermark = (lagMs = IDLE_WATERMARK_LAG_MS) => {
  const slots = new Map<IMessageHeartbeat["stream"], WatermarkSlot>();
  let highestSeq = 0;
  let disposed = false;

  const getSlot = (kind: IMessageHeartbeat["stream"]): WatermarkSlot => {
    let slot = slots.get(kind);
    if (!slot) {
      slot = { control: undefined, idle: false, lastSeq: 0, timer: undefined };
      slots.set(kind, slot);
    }
    return slot;
  };

  const clearSlotTimer = (slot: WatermarkSlot): void => {
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = undefined;
    }
  };

  const armIfBehind = (slot: WatermarkSlot): void => {
    if (disposed || !slot.idle || !slot.control || slot.timer) {
      return;
    }
    if (highestSeq <= slot.lastSeq) {
      return;
    }
    const targetSeq = highestSeq;
    slot.timer = setTimeout(() => {
      slot.timer = undefined;
      if (disposed || !slot.idle || !slot.control) {
        return;
      }
      if (targetSeq > slot.lastSeq) {
        slot.lastSeq = targetSeq;
        slot.control.advanceIdleCursor(String(targetSeq));
      }
      armIfBehind(slot);
    }, lagMs);
    slot.timer.unref?.();
  };

  return {
    noteAdvance(kind: IMessageHeartbeat["stream"], cursor: string): void {
      const seq = toResumeAfter(cursor);
      if (seq === undefined) {
        return;
      }
      const slot = getSlot(kind);
      if (seq > slot.lastSeq) {
        slot.lastSeq = seq;
      }
      if (seq > highestSeq) {
        highestSeq = seq;
      }
      for (const [otherKind, otherSlot] of slots) {
        if (otherKind !== kind) {
          armIfBehind(otherSlot);
        }
      }
    },
    setIdle(
      kind: IMessageHeartbeat["stream"],
      idle: boolean,
      control: CursorIdleControl
    ): void {
      const slot = getSlot(kind);
      slot.idle = idle;
      slot.control = control;
      if (!idle) {
        clearSlotTimer(slot);
        return;
      }
      armIfBehind(slot);
    },
    dispose(): void {
      disposed = true;
      for (const slot of slots.values()) {
        clearSlotTimer(slot);
      }
      slots.clear();
    },
  };
};

export type LineWatermark = ReturnType<typeof createLineWatermark>;
