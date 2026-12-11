import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileCursorStore } from "@/utils/cursor-store";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "spectrum-cursor-store-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

describe("fileCursorStore", () => {
  it("rejects an empty or whitespace file path", () => {
    expect(() => fileCursorStore("")).toThrow();
    expect(() => fileCursorStore("   ")).toThrow();
  });

  it("returns undefined on ENOENT without creating the file", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "cursors.json");
    const store = fileCursorStore(path);

    expect(await store.get("imessage:shared:messages")).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
  });

  it("persists cursors across instances and creates missing parent directories", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "nested", "state", "cursors.json");

    const first = fileCursorStore(path);
    await first.set("imessage:proj:shared:messages", "42");
    await first.set("imessage:proj:shared:polls", "17");

    const second = fileCursorStore(path);
    expect(await second.get("imessage:proj:shared:messages")).toBe("42");
    expect(await second.get("imessage:proj:shared:polls")).toBe("17");
    expect(await second.get("missing")).toBeUndefined();
  });

  it("coalesces concurrent writes atomically without leaving temp files", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "cursors.json");
    const store = fileCursorStore(path);

    await Promise.all([
      store.set("stream-a", "1"),
      store.set("stream-a", "2"),
      store.set("stream-a", "3"),
      store.set("stream-b", "10"),
      store.set("stream-b", "20"),
    ]);

    const files = await readdir(dir);
    expect(files).toEqual(["cursors.json"]);

    const raw = JSON.parse(await readFile(path, "utf8")) as Record<
      string,
      string
    >;
    expect(raw).toEqual({
      "stream-a": "3",
      "stream-b": "20",
    });
  });

  it("deletes stored keys and persists the deletion", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "cursors.json");

    const first = fileCursorStore(path);
    await first.set("a", "1");
    await first.set("b", "2");
    await first.delete?.("a");
    await first.delete?.("non-existent");

    const second = fileCursorStore(path);
    expect(await second.get("a")).toBeUndefined();
    expect(await second.get("b")).toBe("2");
  });

  it("recovers cleanly from invalid or non-object JSON on disk", async () => {
    const dir = await makeTempDir();
    const corruptPath = join(dir, "corrupt.json");
    await writeFile(corruptPath, "{not-valid-json", "utf8");

    const corruptStore = fileCursorStore(corruptPath);
    expect(await corruptStore.get("a")).toBeUndefined();
    await corruptStore.set("a", "99");
    expect(await fileCursorStore(corruptPath).get("a")).toBe("99");

    const arrayPath = join(dir, "array.json");
    await writeFile(arrayPath, JSON.stringify(["1", "2"]), "utf8");

    const arrayStore = fileCursorStore(arrayPath);
    expect(await arrayStore.get("0")).toBeUndefined();
    await arrayStore.set("k", "5");
    expect(await fileCursorStore(arrayPath).get("k")).toBe("5");
  });

  it("retries flushing after a transient write error", async () => {
    const dir = await makeTempDir();
    // Point at a path whose parent is an existing regular file so mkdir/write fails.
    const blocker = join(dir, "not-a-dir");
    await writeFile(blocker, "block", "utf8");
    const path = join(blocker, "cursors.json");

    const store = fileCursorStore(path);
    await expect(store.set("k", "10")).rejects.toThrow();

    // Clear the blocker and retry with the exact same value.
    await rm(blocker);
    await store.set("k", "10");

    expect(await fileCursorStore(path).get("k")).toBe("10");
  });

  it("preserves keys across concurrent fileCursorStore instances targeting the same file", async () => {
    const dir = await makeTempDir();
    const path = join(dir, "shared-cursors.json");

    const storeA = fileCursorStore(path);
    const storeB = fileCursorStore(path);
    await Promise.all([
      storeA.set("stream-a", "10"),
      storeB.set("stream-b", "20"),
    ]);

    const raw = JSON.parse(await readFile(path, "utf8")) as Record<
      string,
      string
    >;
    expect(raw).toEqual({
      "stream-a": "10",
      "stream-b": "20",
    });
  });

  it("aborts flush on non-ENOENT read error without wiping existing keys and retries cleanly", async () => {
    if (process.getuid?.() === 0) {
      return;
    }
    const dir = await makeTempDir();
    const path = join(dir, "protected-cursors.json");
    await writeFile(path, JSON.stringify({ a: "1", b: "2" }), "utf8");

    const store = fileCursorStore(path);
    expect(await store.get("a")).toBe("1");

    await chmod(path, 0o200);
    try {
      await expect(store.set("a", "3")).rejects.toThrow();
    } finally {
      await chmod(path, 0o600);
    }

    // Existing file must be intact (key "b" not wiped).
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      a: "1",
      b: "2",
    });

    // Once readable again, retrying flushes the preserved update alongside "b".
    await store.set("a", "3");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      a: "3",
      b: "2",
    });
  });
});
