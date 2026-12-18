// Checks every component, stores the results, and writes the status.json the page reads.
// Node only, no dependencies. Env: DATA_DIR (default data), OUT (default _site/status.json).
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NPT = (5 * 60 + 45) * MIN; // Nepal is a fixed UTC+05:45, no DST
const STEP_MIN = 5;              // the workflow's schedule
const SAMPLE_DAYS = 31, DAY_DAYS = 90;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const nptDate = (ms) => new Date(ms + NPT).toISOString().slice(0, 10);
const addDays = (date, n) => new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10);

// Dates older than the newest `keep` days (today included).
export const expired = (dates, today, keep) => dates.filter((d) => d < addDays(today, 1 - keep));

const active = (w, ms) => Date.parse(w.start) <= ms && ms < Date.parse(w.end);
export const inWindow = (windows, id, ms) => windows.some((w) => w.components?.includes(id) && active(w, ms));

async function once(c, f) {
  const t0 = performance.now();
  try {
    const res = await f(c.url, { signal: AbortSignal.timeout(10_000) });
    const body = await res.text();
    const up = res.status >= 200 && res.status < 400 && (!c.expect || body.includes(c.expect));
    return { up, ms: up ? Math.round(performance.now() - t0) : null, code: res.status };
  } catch {
    return { up: false, ms: null, code: 0 };
  }
}

// One retry after 5 s before a failure is recorded.
export async function check(c, { fetch: f = fetch, sleep = wait } = {}) {
  const first = await once(c, f);
  if (first.up) return first;
  await sleep(5000);
  return once(c, f);
}

export const addCheck = (d = { checks: 0, up: 0, ms_total: 0, excluded: 0 }, r, excluded) => ({
  checks: d.checks + 1,
  up: d.up + (r.up ? 1 : 0),
  ms_total: d.ms_total + (r.up ? r.ms : 0),
  excluded: d.excluded + (!r.up && excluded ? 1 : 0),
});

export function dayStatus({ checks, up, excluded }) {
  const failed = checks - up - excluded;
  if (failed > 0) return failed * STEP_MIN <= 15 ? "degraded" : "down";
  return excluded > 0 ? "maintenance" : "operational";
}

// Percent. Rounded down, so one failed check never shows as 100.00%.
export function uptime(days) {
  const sum = (k) => days.reduce((a, d) => a + d[k], 0);
  const counted = sum("checks") - sum("excluded");
  return counted > 0 ? Math.floor((sum("up") / counted) * 1e4 + 1e-9) / 100 : null;
}

export const history = (days) =>
  Object.keys(days).sort().reverse().map((date) => ({ date, status: dayStatus(days[date]) }));

export function componentStatus({ maintenance, latest, slowMs }) {
  if (maintenance) return "maintenance";
  if (!latest.up) return "down";
  return latest.ms > slowMs ? "degraded" : "operational";
}

export function overall(statuses, windowActive) {
  const down = statuses.filter((s) => s === "down").length;
  if (!down && windowActive) return "maintenance";
  if (down && down === statuses.length) return "major";
  if (down) return "partial";
  return statuses.includes("degraded") ? "degraded" : "operational";
}

// Averages of {t (ms), v} into buckets of bucketMs, oldest first.
export function rollup(points, bucketMs) {
  const b = new Map();
  for (const { t, v } of points) {
    const k = Math.floor(t / bucketMs) * bucketMs, e = b.get(k) ?? [0, 0];
    b.set(k, [e[0] + v, e[1] + 1]);
  }
  return [...b].sort((a, c) => a[0] - c[0]).map(([k, [s, n]]) => ({ t: new Date(k).toISOString(), v: Math.round(s / n) }));
}

export function series(points, now) {
  const since = (span) => points.filter((p) => p.t > now - span);
  return {
    "24h": since(DAY).map((p) => ({ t: new Date(p.t).toISOString(), v: p.v })),
    "7d": rollup(since(7 * DAY), HOUR),
    "30d": rollup(since(30 * DAY), 6 * HOUR),
  };
}

const readJson = async (path, fallback) => {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (e) { if (e.code === "ENOENT" && fallback !== undefined) return fallback; throw e; }
};

export async function run({ groups, maintenance, incidents, dataDir, out, now = Date.now(), fetch: f, sleep }) {
  const iso = new Date(now).toISOString(), today = nptDate(now);
  const all = groups.flatMap((g) => g.components);
  const results = await Promise.all(all.map((c) => check(c, { fetch: f, sleep })));

  // Raw samples, one file per Nepal day.
  const dir = join(dataDir, "samples");
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, `${today}.jsonl`), all.map((c, i) => JSON.stringify({ t: iso, id: c.id, ...results[i] }) + "\n").join(""));
  const dates = (await readdir(dir)).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).map((n) => n.slice(0, 10)).sort();
  const stale = expired(dates, today, SAMPLE_DAYS);
  for (const d of stale) await rm(join(dir, `${d}.jsonl`));

  // Daily totals.
  const daysFile = join(dataDir, "days.json");
  const days = await readJson(daysFile, {});
  all.forEach((c, i) => {
    const d = (days[c.id] ??= {});
    d[today] = addCheck(d[today], results[i], inWindow(maintenance, c.id, now));
  });
  for (const d of Object.values(days)) for (const k of expired(Object.keys(d), today, DAY_DAYS)) delete d[k];
  await writeFile(daysFile, JSON.stringify(days, null, 2) + "\n");

  // Response times from the samples still on disk.
  const points = {};
  for (const d of dates.filter((d) => !stale.includes(d))) {
    for (const line of (await readFile(join(dir, `${d}.jsonl`), "utf8")).split("\n")) {
      if (!line) continue;
      const s = JSON.parse(line);
      if (s.up) (points[s.id] ??= []).push({ t: Date.parse(s.t), v: s.ms });
    }
  }

  const comp = new Map(all.map((c, i) => {
    const status = componentStatus({ maintenance: inWindow(maintenance, c.id, now), latest: results[i], slowMs: c.slowMs });
    return [c.id, { id: c.id, name: c.name, note: c.note, status, uptime90: uptime(Object.values(days[c.id])), history: history(days[c.id]) }];
  }));
  const feed = {
    updatedAt: iso,
    overall: overall([...comp.values()].map((c) => c.status), maintenance.some((w) => active(w, now))),
    groups: groups.map((g) => ({ name: g.name, components: g.components.map((c) => comp.get(c.id)) })),
    metrics: all.map((c) => ({ id: `${c.id}-latency`, name: `${c.name} response time`, unit: "ms", series: series(points[c.id] ?? [], now) })),
    maintenance,
    incidents,
  };
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(feed) + "\n");
  return feed;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const here = (n) => join(dirname(fileURLToPath(import.meta.url)), n);
  const feed = await run({
    groups: await readJson(here("components.json")),
    maintenance: await readJson(here("maintenance.json")),
    incidents: await readJson(here("incidents.json")),
    dataDir: process.env.DATA_DIR || "data",
    out: process.env.OUT || "_site/status.json",
  });
  for (const g of feed.groups) for (const c of g.components) console.log(`${c.status.padEnd(12)} ${c.id}`);
  console.log(`overall ${feed.overall}`);
}
