import { afterEach, describe, expect, it, vi } from "vitest";
import { UnloadSpillQueue } from "../src/unload-queue.js";

const KEY = "_sp_unload_queue:test";

afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("UnloadSpillQueue", () => {
  it("persists payloads synchronously in sessionStorage and drains them in FIFO order", async () => {
    const queue = new UnloadSpillQueue(KEY);
    const first = new Uint8Array([1, 2, 3, 4]);
    const second = new Uint8Array([5, 6, 7]);

    expect(queue.enqueueSync(first)).toBe(true);
    expect(queue.enqueueSync(second)).toBe(true);
    expect(queue.size()).toBe(2);

    const received: Uint8Array[] = [];
    const sent = await queue.drain(async (bytes) => {
      received.push(bytes);
      return true;
    });

    expect(sent).toBe(2);
    expect(received).toEqual([first, second]);
    expect(queue.size()).toBe(0);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("skips a queued upload acknowledged by the previous document while another upload runs", async () => {
    const oldDocument = new UnloadSpillQueue(KEY);
    const newDocument = new UnloadSpillQueue(KEY);
    const first = new Uint8Array([1]);
    const acknowledged = new Uint8Array([2]);
    const last = new Uint8Array([3]);
    for (const bytes of [first, acknowledged, last]) oldDocument.enqueueSync(bytes);

    let finishFirst: (ok: boolean) => void = () => undefined;
    const firstUpload = new Promise<boolean>(resolve => { finishFirst = resolve; });
    const send = vi.fn().mockReturnValueOnce(firstUpload).mockResolvedValue(true);
    const drained = newDocument.drain(send);
    expect(send).toHaveBeenCalledOnce();
    oldDocument.discardSync(acknowledged);
    finishFirst(true);

    expect(await drained).toBe(2);
    expect(send.mock.calls).toEqual([[first], [last]]);
    expect(newDocument.size()).toBe(0);
  });

  it("evicts oldest entries when total buffered bytes exceed maxQueueBytes", async () => {
    const queue = new UnloadSpillQueue(KEY, 10);
    expect(queue.enqueueSync(new Uint8Array([1, 1, 1, 1, 1, 1]))).toBe(true);
    expect(queue.enqueueSync(new Uint8Array([2, 2, 2, 2, 2, 2]))).toBe(true);

    expect(queue.size()).toBe(1);
    const received: Uint8Array[] = [];
    await queue.drain(async (bytes) => {
      received.push(bytes);
      return true;
    });
    expect(received).toEqual([new Uint8Array([2, 2, 2, 2, 2, 2])]);
  });

  it("drops expired entries and re-queues unsent entries when send fails", async () => {
    vi.useFakeTimers();
    try {
      const queue = new UnloadSpillQueue(KEY, 1024, 1000);
      queue.enqueueSync(new Uint8Array([9, 9]));
      vi.advanceTimersByTime(1500);
      queue.enqueueSync(new Uint8Array([1, 2]));
      queue.enqueueSync(new Uint8Array([3, 4]));

      const attempts: number[] = [];
      const sent = await queue.drain(async (bytes) => {
        attempts.push(bytes[0]!);
        return bytes[0] === 1;
      });

      expect(sent).toBe(1);
      expect(attempts).toEqual([1, 3]);
      expect(queue.size()).toBe(1);

      const retried: Uint8Array[] = [];
      const retrySent = await queue.drain(async (bytes) => {
        retried.push(bytes);
        return true;
      });
      expect(retrySent).toBe(1);
      expect(retried).toEqual([new Uint8Array([3, 4])]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts oldest entries on QuotaExceededError without throwing", () => {
    const queue = new UnloadSpillQueue(KEY);
    expect(queue.enqueueSync(new Uint8Array([1, 2, 3]))).toBe(true);

    const backingStorage = sessionStorage;
    const storage: Storage = {
      get length() {
        return backingStorage.length;
      },
      clear: () => backingStorage.clear(),
      getItem: (key) => backingStorage.getItem(key),
      key: (index) => backingStorage.key(index),
      removeItem: (key) => backingStorage.removeItem(key),
      setItem: vi.fn((key, value) => backingStorage.setItem(key, value)),
    };
    vi.stubGlobal("sessionStorage", storage);
    const setItemSpy = vi.spyOn(storage, "setItem");
    setItemSpy.mockImplementationOnce(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    try {
      expect(queue.enqueueSync(new Uint8Array([4, 5, 6]))).toBe(true);
      expect(queue.size()).toBe(1);
    } finally {
      vi.stubGlobal("sessionStorage", backingStorage);
    }
  });

  it("keeps entry in sessionStorage while send is in flight so rapid page navigation does not drop it", async () => {
    const queue = new UnloadSpillQueue(KEY);
    const payload = new Uint8Array([10, 20, 30]);
    expect(queue.enqueueSync(payload)).toBe(true);

    let resolveSend!: (ok: boolean) => void;
    const draining = queue.drain(
      () => new Promise<boolean>((resolve) => {
        resolveSend = resolve;
      }),
    );

    // While fetch is still in flight on an intermediate page, entry remains persisted.
    expect(queue.size()).toBe(1);
    expect(sessionStorage.getItem(KEY)).toBeTruthy();

    resolveSend(true);
    expect(await draining).toBe(1);
    expect(queue.size()).toBe(0);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });
});
