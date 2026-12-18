# Core Valley status page

The status page for **status.corevalley.ai**. `index.html` is a single static
page with no build step and no framework; it renders from a `status.json` that
a GitHub Action regenerates every 5 minutes. `brand/` and `fonts/` hold the
logo files and self-hosted fonts it uses.

## How it works

`.github/workflows/monitor.yml` runs on a 5-minute schedule, on every push to
`main`, and on demand. Each run:

1. checks every component in `monitor/components.json` (10 s timeout, one retry
   after 5 s before a failure is recorded);
2. appends the results to the `data` branch and commits them there;
3. builds `status.json` and publishes it with the page to GitHub Pages;
4. fails the run if any component is down. GitHub's failed-run email is the
   alert.

Checks run on GitHub's servers, outside Nepal. If the feed is missing or older
than 30 minutes the page says "Checks are delayed." rather than showing green.

## Where the data lives

On the `data` branch, checked out into `data/` by the workflow:

```
samples/YYYY-MM-DD.jsonl   one line per component per run: {t, id, up, ms, code}; 31 days kept
days.json                  per component per day: {checks, up, ms_total, excluded}; 90 days kept
```

Days are Nepal days (fixed UTC+05:45). `status.json` is derived from these and
is not stored anywhere; it exists only in the published site. Each run adds a
commit to `data`; if the branch gets heavy, squash it to one commit.

Uptime is `up / (checks - excluded)` over the kept days. A day is operational
with no failed checks, degraded up to 15 minutes of them (3 checks), down
beyond that, and maintenance if its only failures fell in a maintenance window.

## Bootstrap the `data` branch (once)

Creates an empty `data` branch on the remote without touching your working tree:

```sh
git push origin "$(git commit-tree "$(git hash-object -t tree /dev/null)" -m 'Start data branch')":refs/heads/data
```

Then in the repository settings set Pages, Source, to **GitHub Actions**, and
point the `status` DNS `CNAME` record at `corevalleyai.github.io`. The page's
canonical URL is `https://status.corevalley.ai/`; change the `<link
rel="canonical">` and the Open Graph URL in `index.html` if the hostname
differs.

## Add a component

Add an entry to a group in `monitor/components.json` and push to `main`, for example:

```json
{ "id": "api", "name": "Control-plane API", "note": "api.corevalley.ai", "url": "https://api.corevalley.ai/health", "expect": "ok", "slowMs": 3000 }
```

- `id` is unique and permanent: it keys the stored data and is what incidents
  and maintenance refer to.
- Up means HTTP 200 to 399 and, if `expect` is set, that text appears in the
  body.
- A component is shown as degraded when its latest response took longer than
  `slowMs`.
- Add a group by adding an object with a `name` and a `components` list.

List only what is really checked. Internal components (GPU pods, storage,
tenant networking) need a probe that runs inside np-ktm-1; until one exists,
leave them out rather than implying they are fine because the website is up.

## Post an incident or maintenance

Edit `monitor/incidents.json` or `monitor/maintenance.json` and push to `main`.
The push triggers a run, and the page updates within a couple of minutes.
Both files are lists; put the newest first.

Incident: add an `updates` entry each time the state changes
(`investigating`, `identified`, `monitoring`, `resolved`) and set `status` to
the latest one.

```json
{
  "title": "Elevated response times",
  "status": "monitoring",
  "components": ["website"],
  "updates": [
    { "state": "investigating", "time": "2026-12-18T09:10:00Z", "text": "Responses are slower than usual." },
    { "state": "monitoring", "time": "2026-12-18T09:48:00Z", "text": "A fix is deployed; response times are back to normal." }
  ]
}
```

Maintenance: failed checks inside the window, for the listed components, are
recorded as excluded and do not count against uptime, and the component shows
as maintenance. The exclusion is recorded when the check runs, so removing a
finished window later does not change past days.

```json
{
  "title": "Firmware update, rack A",
  "components": ["website"],
  "start": "2026-12-20T18:00:00Z",
  "end": "2026-12-20T20:00:00Z",
  "note": "Brief interruptions are expected."
}
```

Times are ISO 8601 in UTC; the page shows them in Nepal Time.

## Run locally

```sh
DATA_DIR=/path/to/data OUT=/path/to/site/status.json node monitor/run.mjs
cp -r index.html brand fonts /path/to/site/
python3 -m http.server 8767 --bind 127.0.0.1 --directory /path/to/site
node --test monitor/
```

`DATA_DIR` defaults to `data/` and `OUT` to `_site/status.json`; both are
ignored by git. Node 22 or newer, no dependencies. The script exits 0 even when
a component is down, so the data is always saved.

## Feed format

`status.json` is what the page reads. `monitor/run.mjs` writes it:

```jsonc
{
  "updatedAt": "2026-12-18T04:15:00Z",      // ISO 8601, UTC; null or older than 30 minutes = "Checks are delayed."
  "overall": "operational",                 // operational | degraded | partial | major | maintenance | unknown
  "groups": [
    { "name": "Customer surfaces", "components": [
      {
        "id": "website", "name": "Website", "note": "corevalley.ai",
        "status": "operational",              // operational | degraded | down | maintenance | unknown
        "uptime90": 99.97,                    // percent over the kept days, or null
        "history": [                          // newest first, one per day that has data, max 90
          { "date": "2026-12-18", "status": "operational" },
          { "date": "2026-12-17", "status": "degraded" }
        ]
      }
    ]}
  ],
  "metrics": [
    { "id": "website-latency", "name": "Website response time", "unit": "ms",
      "series": { "24h": [ { "t": "2026-12-18T04:00:00Z", "v": 142 } ], "7d": [], "30d": [] } }
  ],
  "maintenance": [],                        // as monitor/maintenance.json
  "incidents": []                           // as monitor/incidents.json
}
```

Everything is optional except `groups`; missing fields render as "no data".
`index.html` carries a fallback with every status `unknown`, shown only if
`status.json` cannot be read, so the page never shows a made-up number.

## Editing the page

The page's copy and colours are in `index.html`. Colours follow the design
system tokens (Carbon, Ink, Hydro); the page is dark only. Keep the file under
~40 KB and dependency-free so it stays independent of the main site's build and
survives a main-site outage, which is when it matters.
