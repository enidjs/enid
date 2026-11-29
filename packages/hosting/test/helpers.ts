/** Small helpers shared by this package's tests. */
import assert from "node:assert/strict";
import type { SecretBroker } from "@enidjs/core";
import { HostingError, type HostingErrorCode } from "../src/index";

let passed = 0;
export const ok = (name: string): void => {
  passed++;
  console.log(`ok  ${name}`);
};
export const done = (file: string): void => console.log(`\n${file}: ${passed} checks passed`);

/** A broker over a map, recording which references were used. */
export function memoryBroker(values: Record<string, string>): SecretBroker & { used: string[]; set(ref: string, value: string): void } {
  const used: string[] = [];
  return {
    used,
    set: (ref, value) => void (values[ref] = value),
    async use(ref, fn) {
      used.push(ref);
      const value = values[ref];
      if (value === undefined) throw new Error(`no secret is stored under ${ref}`);
      return fn(value);
    },
  };
}

/** The value, asserting it is there: the tests' stand-in for a non-null assertion. */
export function must<T>(value: T | null | undefined, what = "a value"): T {
  assert.ok(value !== undefined && value !== null, `expected ${what}`);
  return value;
}

/** Asserts the promise rejects with a HostingError of this code, whose message matches. */
export async function refuses(p: Promise<unknown> | (() => unknown), code: HostingErrorCode, message?: RegExp): Promise<HostingError> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    assert.ok(e instanceof HostingError, `expected a HostingError, got ${String(e)}`);
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
    if (message) assert.match(e.message, message);
    return e;
  }
  assert.fail(`expected a ${code} refusal`);
}
