import assert from "node:assert/strict";
import { test } from "node:test";

// The service only asks react-native which platform it is on; the real package cannot load in Node.
const reactNative = require.resolve("react-native");
require.cache[reactNative] = { id: reactNative, filename: reactNative, loaded: true, exports: { Platform: { OS: "android" } } } as unknown as NodeJS.Module;
const { lookupOpenFoodFactsProduct } = require("../src/services/openFoodFacts") as typeof import("../src/services/openFoodFacts");

function withFetch(reply: () => Response, run: () => Promise<void>) {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => reply()) as typeof fetch;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

test("a barcode reply that stops halfway ends in an error instead of looking up forever", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await withFetch(
    () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode('{"status":1,')) }), { status: 200 }),
    async () => {
      const lookup = lookupOpenFoodFactsProduct("0123456789012", "2026-10-22");
      // Let the headers arrive before the time limit passes.
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(12000);
      assert.deepEqual(await lookup, {
        status: "error",
        message: "Could not reach Open Food Facts.",
        detail: "Check your connection or try the barcode again."
      });
    }
  );
});

test("a barcode Open Food Facts does not know is not found, even when the reply is not JSON", async () => {
  await withFetch(
    () => new Response("<html>Not found</html>", { status: 404 }),
    async () => assert.equal((await lookupOpenFoodFactsProduct("0123456789012", "2026-10-22")).status, "not-found")
  );
});
