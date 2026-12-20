import asyncHooks from "node:async_hooks";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { logSafely } from "../src/log.js";

/** Drain microtasks and a macrotask turn so any unhandledRejection would surface. */
async function flushRejections(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("logSafely", () => {
  it("runs synchronous loggers synchronously with zero Promise allocations and zero microtasks", async () => {
    const events: string[] = [];
    let promisesCreated = 0;
    const hook = asyncHooks.createHook({
      init(_asyncId, type) {
        if (type === "PROMISE") promisesCreated++;
      },
    });
    const originalQueueMicrotask = globalThis.queueMicrotask;
    const microtaskSpy = vi.fn((cb: VoidFunction) => originalQueueMicrotask(cb));
    globalThis.queueMicrotask = microtaskSpy;

    hook.enable();
    try {
      const result: unknown = logSafely(() => {
        events.push("sync-log");
      });
      events.push("after-call");

      // Returning undefined (not a Promise/thenable) ensures logSafely is synchronous.
      expect(result).toBeUndefined();
      expect(events).toEqual(["sync-log", "after-call"]);
      expect(promisesCreated).toBe(0);
      expect(microtaskSpy).not.toHaveBeenCalled();

      // Verify primitives and non-thenable objects/functions also allocate zero Promises.
      // biome-ignore lint/suspicious/noThenProperty: Intentionally testing non-function then property in logSafely
      for (const value of [undefined, null, 0, 42, "ok", true, Symbol("s"), 10n, {}, { then: "not-a-fn" }, () => {}]) {
        const ret: unknown = logSafely(() => value);
        expect(ret).toBeUndefined();
      }
      expect(promisesCreated).toBe(0);
      expect(microtaskSpy).not.toHaveBeenCalled();
    } finally {
      hook.disable();
      globalThis.queueMicrotask = originalQueueMicrotask;
    }

    await flushRejections();
  });

  it("contains synchronous throws without rethrowing", () => {
    const ret: unknown = logSafely(() => {
      throw new Error("sync logger failure");
    });
    expect(ret).toBeUndefined();
  });

  it("contains rejected native Promises with zero unhandledRejection events", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      // Already-rejected promise
      logSafely(() => Promise.reject(new Error("immediate rejection")));

      // Async function throwing after an await
      logSafely(async () => {
        await Promise.resolve();
        throw new Error("delayed rejection");
      });

      await flushRejections();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("contains rejected cross-realm Promises with zero unhandledRejection events", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      logSafely(() => vm.runInNewContext("Promise.reject(new Error('cross-realm rejection'))"));
      await flushRejections();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("contains rejected custom object and function thenables and reads .then only once", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      // Custom object thenable with getter tracking read count and receiver binding
      let getterReads = 0;
      let receivedThis: unknown;
      let rejectedCalled = false;
      const objectThenable = {
        // biome-ignore lint/suspicious/noThenProperty: Intentionally testing custom object thenable handling in logSafely
        get then() {
          getterReads++;
          return function (this: unknown, _onFulfilled?: unknown, onRejected?: (reason: unknown) => void) {
            receivedThis = this;
            queueMicrotask(() => {
              rejectedCalled = true;
              onRejected?.(new Error("custom object thenable failed"));
            });
          };
        },
      };

      logSafely(() => objectThenable);
      expect(getterReads).toBe(1);
      expect(receivedThis).toBe(objectThenable);

      // Custom function thenable
      let fnThenCalled = false;
      const fnThenable = Object.assign(() => {}, {
        // biome-ignore lint/suspicious/noThenProperty: Intentionally testing custom function thenable handling in logSafely
        then(_onFulfilled?: unknown, onRejected?: (reason: unknown) => void) {
          fnThenCalled = true;
          onRejected?.(new Error("custom function thenable failed"));
        },
      });
      logSafely(() => fnThenable);
      expect(fnThenCalled).toBe(true);

      await flushRejections();
      expect(rejectedCalled).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("contains throwing .then getters, throwing .then() calls, and revoked proxies", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      // biome-ignore lint/suspicious/noThenProperty: Intentionally testing throwing then getter in logSafely
      const throwingGetter = Object.defineProperty({}, "then", {
        get() {
          throw new Error("getter exploded");
        },
      });
      expect(() => logSafely(() => throwingGetter)).not.toThrow();

      const throwingThenCall = {
        // biome-ignore lint/suspicious/noThenProperty: Intentionally testing throwing then() call in logSafely
        then() {
          throw new Error("then() exploded");
        },
      };
      expect(() => logSafely(() => throwingThenCall)).not.toThrow();

      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      expect(() => logSafely(() => proxy)).not.toThrow();

      await flushRejections();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
