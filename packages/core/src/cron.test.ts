/**
 * Cron schedules (BUILD_PLAN M3-8): parsing, matching, and the latest slot.
 * Run: tsx src/cron.test.ts
 */
import assert from "node:assert/strict";
import { cronMatches, latestSlot, parseCron, type CronSchedule } from "./cron";

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

const cron = (s: string): CronSchedule => {
  const r = parseCron(s);
  assert.ok(r.ok, `${s}: ${r.ok ? "" : r.error}`);
  return r.schedule;
};
const at = (iso: string) => new Date(iso);

test("fields: numbers, lists, ranges, steps, and Sunday as 0 or 7", () => {
  const s = cron("0,30 9-17/2 * * 1-5");
  assert.deepEqual([...s.minutes], [0, 30]);
  assert.deepEqual([...s.hours], [9, 11, 13, 15, 17]);
  assert.deepEqual([...s.weekdays], [1, 2, 3, 4, 5]);
  assert.deepEqual([...cron("*/20 * * * *").minutes], [0, 20, 40]);
  assert.deepEqual([...cron("5/20 * * * *").minutes], [5, 25, 45], "a step from a start runs to the end");
  assert.deepEqual([...cron("0 0 * * 7").weekdays], [0]);
  assert.equal(cronMatches(cron("0 9 * * 0"), at("2026-11-22T09:00:00Z")), true, "2026-11-22 is a Sunday");
});

test("matching, in UTC; with both day fields restricted, either day matches", () => {
  const monday9 = cron("0 9 * * 1");
  assert.equal(cronMatches(monday9, at("2026-11-23T09:00:59Z")), true, "seconds are ignored");
  assert.equal(cronMatches(monday9, at("2026-11-23T09:01:00Z")), false);
  assert.equal(cronMatches(monday9, at("2026-11-24T09:00:00Z")), false, "a Tuesday");
  const either = cron("0 0 1 * 1");
  assert.equal(cronMatches(either, at("2026-12-01T00:00:00Z")), true, "the first of the month (a Tuesday)");
  assert.equal(cronMatches(either, at("2026-11-23T00:00:00Z")), true, "a Monday");
  assert.equal(cronMatches(either, at("2026-11-24T00:00:00Z")), false);
  assert.equal(cronMatches(cron("0 0 1 * *"), at("2026-11-23T00:00:00Z")), false, "only the day of month restricted");
});

test("errors say what to write", () => {
  const cases: [string, RegExp][] = [
    ["* * *", /has 3 fields; a schedule has five/],
    ["60 * * * *", /minute field "60" is outside 0-59/],
    ["0 24 * * *", /hour field "24" is outside 0-23/],
    ["0 0 0 * *", /day of month field "0" is outside 1-31/],
    ["0 0 * 13 *", /month field "13" is outside 1-12/],
    ["0 0 * * 8", /day of week field "8" is outside 0-7/],
    ["0 9 * * MON", /not valid: use \*, a number/],
    ["@daily", /has 1 fields/],
    ["*/0 * * * *", /step of 0/],
    ["5-1 * * * *", /outside 0-59/],
    ["0 0 L * *", /not valid/],
    ["x".repeat(101), /at most 100 characters/],
  ];
  for (const [s, pattern] of cases) {
    const r = parseCron(s);
    assert.ok(!r.ok && pattern.test(r.error), `${s}: ${r.ok ? "parsed" : r.error}`);
  }
});

test("the latest slot: now when due, else the last one missed, within the look-back", () => {
  const every15 = cron("*/15 * * * *");
  assert.equal(latestSlot(every15, at("2026-11-24T10:15:42Z"))?.toISOString(), "2026-11-24T10:15:00.000Z");
  assert.equal(latestSlot(every15, at("2026-11-24T10:29:00Z"))?.toISOString(), "2026-11-24T10:15:00.000Z");
  const weekly = cron("0 9 * * 1");
  assert.equal(
    latestSlot(weekly, at("2026-11-26T12:00:00Z"))?.toISOString(),
    "2026-11-23T09:00:00.000Z",
    "a tick on Thursday catches Monday's",
  );
  const monthly = cron("0 0 1 * *");
  assert.equal(latestSlot(monthly, at("2026-11-24T00:00:00Z")), null, "not due within a week");
  assert.equal(latestSlot(monthly, at("2026-11-24T00:00:00Z"), 31 * 24 * 60)?.toISOString(), "2026-11-01T00:00:00.000Z");
});

console.log(`\n${passed} tests passed`);
