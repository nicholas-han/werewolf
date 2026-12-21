import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apply } from "../index.js";

// The harness rejects a tool result that is not lossless JSON: no `undefined`,
// no non-finite numbers or -0, no class instances, no cycles. Mirror those rules
// so a snapshot that would fail inside DSH fails here first, with the path.
function losslessViolations(value, path = "value", ancestors = new Set()) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return [];
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return [`${path}: non-finite number`];
    if (Object.is(value, -0)) return [`${path}: negative zero`];
    return [];
  }
  if (typeof value !== "object") return [`${path}: ${typeof value}`];
  if (ancestors.has(value)) return [`${path}: cycle`];

  ancestors.add(value);
  const found = [];
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        found.push(`${path}[${index}]: hole`);
        continue;
      }
      found.push(...losslessViolations(value[index], `${path}[${index}]`, ancestors));
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) {
      found.push(`${path}: not a plain object`);
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || !Object.prototype.propertyIsEnumerable.call(value, key)) {
        found.push(`${path}: non-enumerable or symbol key ${String(key)}`);
        continue;
      }
      found.push(...losslessViolations(value[key], `${path}.${key}`, ancestors));
    }
  }
  ancestors.delete(value);
  return found;
}

function assertLosslessJson(value, label) {
  assert.deepEqual(losslessViolations(value), [], `${label} must be lossless JSON`);
}

function mockContext() {
  const routes = [];
  const tools = [];
  const disposers = [];

  const ctx = {
    connection: { requestRejection: () => undefined },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    tools: {
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
    effect(factory) {
      const disposer = factory();
      if (typeof disposer === "function") disposers.push(disposer);
    },
  };

  return { ctx, routes, tools, disposers };
}

function withTempHome() {
  const home = mkdtempSync(join(tmpdir(), "werewolf-json-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  return {
    home,
    restore() {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function waitFor(runtime, predicate, timeoutMs = 120000) {
  const started = Date.now();
  for (;;) {
    const state = runtime.snapshot();
    assertLosslessJson(state, "snapshot");
    if (predicate(state)) return state;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out; last status=${state.status} ${state.error || ""}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

test("the idle tool result is lossless JSON", async () => {
  const temp = withTempHome();
  const { ctx, tools, disposers } = mockContext();
  const runtime = apply(ctx);
  try {
    assertLosslessJson(runtime.snapshot(), "idle snapshot");
    assertLosslessJson(await tools[0].execute({ action: "state" }), "idle tool state");
    assertLosslessJson(
      await tools[0].execute({ action: "speed", speed: "fast" }),
      "idle tool speed",
    );
  } finally {
    runtime.dispose();
    for (const dispose of disposers) dispose();
    temp.restore();
  }
});

test("tool results stay lossless JSON while a game runs", { timeout: 180000 }, async () => {
  const temp = withTempHome();
  const { ctx, tools, disposers } = mockContext();
  const runtime = apply(ctx);
  try {
    // Start through the runtime, not the tool: the tool schema has no `seed`
    // and `executeWerewolf()` does not forward one, so a tool call would deal a
    // random board and make a failure hard to reproduce.
    runtime.startGame({ board: 1, humanSeat: 0, speed: "fast", godView: true, seed: 4243 });

    const state = await waitFor(runtime, (value) =>
      ["finished", "error", "aborted"].includes(value.status),
    );
    assert.equal(state.status, "finished", state.error || "");
    assert.ok(state.events.length > 0, "a finished game reports events");

    assertLosslessJson(await tools[0].execute({ action: "state" }), "finished tool state");
    assertLosslessJson(await tools[0].execute({ action: "abort" }), "tool abort");
  } finally {
    runtime.dispose();
    for (const dispose of disposers) dispose();
    temp.restore();
  }
});

test("a pending ask and its answer stay lossless JSON", { timeout: 120000 }, async () => {
  const temp = withTempHome();
  const { ctx, tools, disposers } = mockContext();
  const runtime = apply(ctx);
  try {
    // Seeded through the runtime for the same reason as the test above.
    runtime.startGame({ board: 1, humanSeat: 1, speed: "fast", seed: 1234 });

    const state = await waitFor(
      runtime,
      (value) => Boolean(value.pendingAsk) || ["finished", "error"].includes(value.status),
    );
    assert.ok(state.pendingAsk, state.error || "the human seat should be asked");

    assertLosslessJson(await tools[0].execute({ action: "state" }), "tool state with an ask");
    assertLosslessJson(
      await tools[0].execute({
        action: "auto",
        sessionId: state.sessionId,
        askId: state.pendingAsk.id,
      }),
      "tool auto",
    );
  } finally {
    runtime.dispose();
    for (const dispose of disposers) dispose();
    temp.restore();
  }
});

test("the new action answers within its declared schema", { timeout: 60000 }, async () => {
  const temp = withTempHome();
  const { ctx, tools, disposers } = mockContext();
  const runtime = apply(ctx);
  try {
    // Only shape is asserted here, so the random deal the tool deals is fine:
    // `new` must answer with the same lossless snapshot the panel reads.
    assertLosslessJson(
      await tools[0].execute({
        action: "new",
        board: 1,
        humanSeat: 0,
        speed: "fast",
        godView: true,
      }),
      "tool new",
    );
    assertLosslessJson(await tools[0].execute({ action: "abort" }), "tool abort after new");
  } finally {
    runtime.dispose();
    for (const dispose of disposers) dispose();
    temp.restore();
  }
});
