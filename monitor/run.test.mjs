import assert from "node:assert/strict";
import { test } from "node:test";
import { addCheck, check, componentStatus, dayStatus, expired, history, inWindow, nptDate, overall, rollup, series, uptime } from "./run.mjs";

const day = (checks, up, excluded = 0) => ({ checks, up, ms_total: up * 100, excluded });
const reply = (status, body = "") => async () => ({ status, text: async () => body });
const c = { url: "https://example.test/", expect: "hello" };

test("day status thresholds at 5 minutes per check", () => {
  assert.equal(dayStatus(day(288, 288)), "operational");
  assert.equal(dayStatus(day(288, 287)), "degraded"); // 5 min
  assert.equal(dayStatus(day(288, 285)), "degraded"); // 15 min
  assert.equal(dayStatus(day(288, 284)), "down"); // 20 min
});

test("failures excluded by maintenance do not count", () => {
  assert.equal(dayStatus(day(288, 280, 8)), "maintenance");
  assert.equal(dayStatus(day(288, 278, 8)), "degraded"); // 2 real failures on top
  assert.equal(dayStatus(day(288, 288, 0)), "operational");
});

test("a failed check inside a window is excluded, a passed one is not", () => {
  const w = [{ components: ["a"], start: "2026-12-18T10:00:00Z", end: "2026-12-18T12:00:00Z" }];
  const at = (iso, id = "a") => inWindow(w, id, Date.parse(iso));
  assert.ok(at("2026-12-18T10:00:00Z")); // start is inclusive
  assert.ok(!at("2026-12-18T12:00:00Z")); // end is exclusive
  assert.ok(!at("2026-12-18T11:00:00Z", "b")); // component not listed
  assert.deepEqual(addCheck(undefined, { up: false }, true), { checks: 1, up: 0, ms_total: 0, excluded: 1 });
  assert.deepEqual(addCheck(undefined, { up: false }, false), { checks: 1, up: 0, ms_total: 0, excluded: 0 });
  assert.deepEqual(addCheck(day(1, 1), { up: true, ms: 250 }, true), { checks: 2, up: 2, ms_total: 350, excluded: 0 });
});

test("uptime is up over checks minus excluded, as a percent", () => {
  assert.equal(uptime([day(100, 100)]), 100);
  assert.equal(uptime([day(100, 90), day(100, 100)]), 95);
  assert.equal(uptime([day(100, 90, 10)]), 100); // the 10 failures were excluded
  assert.equal(uptime([day(100, 95, 2)]), 96.93); // 95 / 98
  assert.equal(uptime([day(10000, 9999)]), 99.99); // never rounds up to 100
  assert.equal(uptime([day(5, 0, 5)]), null);
  assert.equal(uptime([]), null);
});

test("history is newest first", () => {
  const h = history({ "2026-12-16": day(288, 288), "2026-12-18": day(288, 280), "2026-12-17": day(288, 286) });
  assert.deepEqual(h, [
    { date: "2026-12-18", status: "down" },
    { date: "2026-12-17", status: "degraded" },
    { date: "2026-12-16", status: "operational" },
  ]);
});

test("component status", () => {
  const up = { up: true, ms: 800, code: 200 };
  assert.equal(componentStatus({ maintenance: true, latest: { up: false }, slowMs: 3000 }), "maintenance");
  assert.equal(componentStatus({ maintenance: false, latest: { up: false }, slowMs: 3000 }), "down");
  assert.equal(componentStatus({ maintenance: false, latest: { ...up, ms: 3001 }, slowMs: 3000 }), "degraded");
  assert.equal(componentStatus({ maintenance: false, latest: { ...up, ms: 3000 }, slowMs: 3000 }), "operational");
});

test("overall", () => {
  assert.equal(overall(["operational", "operational"], false), "operational");
  assert.equal(overall(["operational", "degraded"], false), "degraded");
  assert.equal(overall(["operational", "down"], false), "partial");
  assert.equal(overall(["down", "down"], false), "major");
  assert.equal(overall(["operational", "maintenance"], true), "maintenance");
  assert.equal(overall(["operational", "degraded"], true), "maintenance");
  assert.equal(overall(["operational", "down"], true), "partial");
  assert.equal(overall(["down"], true), "major");
});

test("pruning keeps 31 days of samples and 90 days of totals", () => {
  const today = "2026-12-18";
  assert.deepEqual(expired(["2026-11-16", "2026-11-17", "2026-11-18", "2026-12-18"], today, 31), ["2026-11-16", "2026-11-17"]);
  assert.deepEqual(expired(["2026-09-18", "2026-09-19", "2026-09-20", "2026-12-18"], today, 90), ["2026-09-18", "2026-09-19"]);
  assert.deepEqual(expired(["2025-12-01", "2025-12-02"], "2026-03-01", 90), ["2025-12-01"]); // across a year end
});

test("a failed check is retried once after 5 s", async () => {
  let calls = 0, slept = [];
  const flaky = async () => (++calls === 1 ? reply(503)() : reply(200, "hello world")());
  const r = await check(c, { fetch: flaky, sleep: async (ms) => slept.push(ms) });
  assert.equal(r.up, true);
  assert.equal(r.code, 200);
  assert.equal(typeof r.ms, "number");
  assert.equal(calls, 2);
  assert.deepEqual(slept, [5000]);
});

test("two failures in a row record down", async () => {
  let calls = 0;
  const f = async () => { calls++; throw new Error("timeout"); };
  const r = await check(c, { fetch: f, sleep: async () => {} });
  assert.deepEqual(r, { up: false, ms: null, code: 0 });
  assert.equal(calls, 2);
});

test("a pass needs no retry; a missing expect string, 404 and 200 without the text are down", async () => {
  let calls = 0;
  const once = async () => { calls++; return reply(200, "hello")(); };
  assert.equal((await check(c, { fetch: once, sleep: async () => {} })).up, true);
  assert.equal(calls, 1);
  const none = { sleep: async () => {} };
  assert.equal((await check(c, { ...none, fetch: reply(200, "parked domain") })).up, false);
  assert.deepEqual(await check(c, { ...none, fetch: reply(404, "hello") }), { up: false, ms: null, code: 404 });
  assert.equal((await check({ url: c.url }, { ...none, fetch: reply(302) })).up, true); // no expect, 3xx counts
});

test("days roll over at 00:00 Nepal Time, which is 18:15 UTC", () => {
  assert.equal(nptDate(Date.parse("2026-12-17T18:14:59Z")), "2026-12-17");
  assert.equal(nptDate(Date.parse("2026-12-17T18:15:00Z")), "2026-12-18");
  assert.equal(nptDate(Date.parse("2026-12-17T23:59:00Z")), "2026-12-18");
  assert.equal(nptDate(Date.parse("2026-12-18T00:00:00Z")), "2026-12-18");
  assert.equal(nptDate(Date.parse("2026-12-31T18:15:00Z")), "2027-01-01");
});

test("response-time rollups", () => {
  const t = (iso) => Date.parse(iso);
  const pts = [
    { t: t("2026-12-18T10:05:00Z"), v: 100 },
    { t: t("2026-12-18T10:35:00Z"), v: 201 },
    { t: t("2026-12-18T11:05:00Z"), v: 300 },
    { t: t("2026-12-10T10:05:00Z"), v: 999 },
  ].sort((a, b) => a.t - b.t);
  assert.deepEqual(rollup(pts.slice(1), 3_600_000), [
    { t: "2026-12-18T10:00:00.000Z", v: 151 },
    { t: "2026-12-18T11:00:00.000Z", v: 300 },
  ]);
  const s = series(pts, t("2026-12-18T12:00:00Z"));
  assert.equal(s["24h"].length, 3);
  assert.deepEqual(s["24h"][0], { t: "2026-12-18T10:05:00.000Z", v: 100 });
  assert.equal(s["7d"].length, 2); // the Dec 10 point is 8 days old
  assert.deepEqual(s["30d"].map((p) => p.v), [999, 200]); // 6-hour buckets: Dec 10 06-12, Dec 18 06-12
});
