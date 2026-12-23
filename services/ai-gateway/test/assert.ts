import nodeAssert from "node:assert/strict";

/**
 * node:assert/strict, except that a bare `assert.ok(expr)` always carries a message. Without one,
 * Node rebuilds the message by re-parsing the source file, which hangs on transpiled TypeScript
 * and turns a failed assertion into a stuck test run.
 */
const ok = (value: unknown, message?: string | Error): void => nodeAssert.ok(value, message ?? "assertion failed");
const wrapped: typeof nodeAssert = Object.assign(
  (value: unknown, message?: string | Error) => nodeAssert(value, message ?? "assertion failed"),
  nodeAssert,
  { ok },
) as unknown as typeof nodeAssert;
export default wrapped;
