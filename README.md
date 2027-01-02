# statusfile

Uptime monitoring and a public status page from a single config file.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18.17-3c873a.svg)](package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-2-brightgreen.svg)](package.json)

No database, no account, no dashboard to click through. Write down what you want watched, run one command, and you get a status page, response time charts, 90 days of history and alerts on Discord, Slack, Telegram, ntfy, email or any webhook. Visitors can subscribe by email, and the page speaks six languages.

![An outage being detected and recovering](docs/outage.gif)

## Why

Most uptime tools want you to set everything up by clicking through a web UI, then keep it alive with a database. statusfile is the opposite:

- **One file.** Your monitors live in `statusfile.yml`, so they can be versioned, reviewed and copied between servers.
- **Live reload.** Save the file and the changes apply right away. If you break it, statusfile tells you exactly what's wrong and keeps running the last good version.
- **Friendly errors.** Typos come with suggestions (`unknown option "intervall", did you mean "interval"?`).
- **Tiny.** Plain Node with two dependencies, data stored in a single JSON file. Runs fine on a Raspberry Pi or the cheapest VPS you can find.
- **No false alarms.** Retries, maintenance windows and optional second opinions from other servers before anything counts as down.

This is a complete config:

```yaml
title: Acme Status
monitors:
  - name: Website
    url: https://acme.com
  - name: API
    url: https://api.acme.com/health
    json: { status: ok }
  - name: Database
    tcp: db.acme.com:5432
alerts:
  - discord: ${DISCORD_WEBHOOK}
```

## Features

- **Monitors:** websites and APIs (status codes, text, JSON fields, response time), open ports, ping, DNS records, SSL certificate expiry, and heartbeats for cron jobs.
- **Status page:** 90 day history bars you can click for that day's incidents, 24 hour response charts, incident timelines, notices, scheduled maintenance, light and dark mode, works on phones.
- **Alerts:** Discord, Slack, Telegram, ntfy, email and webhooks, with per channel routing, retries before alerting and "still down" reminders.
- **For your users:** email subscriptions with double opt-in, an RSS feed, an embeddable widget, badges, and six languages.
- **Make it yours:** logo, custom CSS, extra pages with their own monitors, and password protected pages.
- **For ops:** Prometheus metrics, a JSON API, maintenance windows that pause alerts, and remote agents that double check failures from somewhere else.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img alt="Status page with history bars and an incident timeline" src="docs/screenshot.png">
</picture>

## Quick start

```bash
git clone https://github.com/x7/statusfile.git && cd statusfile
npm install
node bin/statusfile.js
```

On the first run statusfile creates a `statusfile.yml` with working examples and opens the status page at http://localhost:3000. Edit the file and watch the page update.

Install it globally to get the `statusfile` command anywhere:

```bash
npm install -g .
statusfile init    # starter config in the current folder
statusfile check   # run every monitor once and print the results
statusfile         # start monitoring
```

## Configuration

A complete config can be this short:

```yaml
title: Acme Status

monitors:
  - name: Website
    url: https://acme.com

  - name: Database
    tcp: db.acme.internal:5432

alerts:
  - discord: ${DISCORD_WEBHOOK}
```

Durations are written like `30s`, `5m`, `2h` or `7d`. Use `${ENV_VAR}` anywhere to keep secrets out of the file, or `${ENV_VAR:-default}` for a fallback.

### Monitor types

The key you use decides what gets checked.

| Key | Checks | Example |
| --- | --- | --- |
| `url` | A website or API answers with a good status code | `url: https://acme.com/health` |
| `tcp` | A port accepts connections | `tcp: db.acme.com:5432` |
| `ssl` | A certificate is valid and not about to expire | `ssl: acme.com` |
| `dns` | A DNS record resolves (to the right value) | `dns: acme.com` |
| `ping` | A host answers ping (uses the system `ping` command) | `ping: 192.168.1.1` |
| `heartbeat` | A cron job or script checked in on time | `heartbeat: 24h` |

### Options for every monitor

| Option | Default | What it does |
| --- | --- | --- |
| `name` | required | Shown on the page and in alerts |
| `group` | none | Puts monitors under a shared heading |
| `interval` | `60s` | How often to check |
| `timeout` | `10s` | How long to wait for an answer |
| `retries` | `1` | Extra failed checks before it counts as down |
| `slow` | off | Marks the monitor degraded when a check takes longer than this |
| `public` | `true` | `false` keeps it off the status page but still alerts |
| `alerts` | `true` | `false` mutes alerts for this monitor |
| `remind` | off | Send "still down" reminders this often, like `1h`. `false` turns it off for one monitor |
| `id` | from name | Used in URLs like `/ping/<id>` and `/badge/<id>.svg` |
| `status` | from checks | Set it yourself: `up`, `degraded`, `down` or `maintenance`. Checks pause and no alerts go out |
| `message` | none | Shown next to a `status` you set, like "Our email provider is delayed" |

`interval`, `timeout`, `retries` and `remind` can also be set at the top of the file to change the default for every monitor.

### Type specific options

| Type | Option | Default | What it does |
| --- | --- | --- | --- |
| `url` | `expect` | `200-399` | Accepted status codes: `200`, `[200, 204]`, `2xx` |
| `url` | `contains` | none | Text that must appear in the response body. One or a list |
| `url` | `excludes` | none | Text that must not appear, like `Error` or `Maintenance mode`. One or a list |
| `url` | `json` | none | Fields the JSON response must match, see below |
| `url` | `method` | `GET` | HTTP method |
| `url` | `headers` | none | Extra request headers |
| `url` | `body` | none | Request body. Objects are sent as JSON |
| `url` | `redirects` | `true` | Follow redirects |
| `ssl` | `warn` | `14d` | Degraded when the certificate expires within this |
| `dns` | `record` | `A` | `A`, `AAAA`, `CNAME`, `MX`, `NS` or `TXT` |
| `dns` | `expect` | none | Value(s) the record must contain |
| `dns` | `server` | system | DNS server to ask, like `1.1.1.1` |
| `heartbeat` | `grace` | 20% of the period | Extra time before a missed ping counts |
| `heartbeat` | `token` | none | Require `?token=...` on pings |

### Checking JSON

`json` checks fields in an API's response. Use dots for nested fields, and `>`, `<`, `>=`, `<=` or `!=` to compare:

```yaml
  - name: API
    url: https://api.acme.com/health
    json:
      status: ok
      database.connected: true
      queue.waiting: "< 500"
```

When a field doesn't match, the monitor goes down with a message like `queue.waiting is 812, expected < 500`. Rules with `>`, `<`, `>=` or `<=` need a number, so an empty field (`null`) counts as down too.

### Page settings

| Option | Default | What it does |
| --- | --- | --- |
| `title` | `Status` | Page heading and browser tab |
| `description` | none | Line under the heading |
| `url` | none | Public address of the page, used for links in alerts |
| `port` | `3000` | Port to listen on (or `PORT`, or `--port`) |
| `host` | `0.0.0.0` | Address to bind to |
| `data` | `statusfile-data.json` | Where history is stored, relative to the config |
| `timezone` | server's | Timezone for maintenance times, like `Europe/London` |
| `logo` | none | Image URL, or an svg/png/jpg/webp file next to the config |
| `homepage` | none | Makes the logo and title link back to your site |
| `css` | none | A `.css` file next to the config, loaded after the built in styles |
| `language` | `en` | Page and email language: `en`, `de`, `es`, `fr`, `nl` or `pt` |
| `subscriptions` | off | Let visitors subscribe by email, see below |
| `metrics` | off | `true` to serve Prometheus metrics, see below |

## Alerts

statusfile sends a message when something goes down, gets degraded or recovers. Never one per failed check. Chat channels get the first 1000 characters of a very long error.

If a channel can't be reached or is busy, statusfile keeps trying for 10 minutes.

```yaml
alerts:
  - discord: https://discord.com/api/webhooks/...
  - slack: https://hooks.slack.com/services/...
  - ntfy: my-secret-topic            # or https://ntfy.example.com/topic
    token: ${NTFY_TOKEN}             # optional, for protected topics
  - telegram: { token: ${TELEGRAM_TOKEN}, chat: 123456789 }
  - webhook: https://example.com/hooks/statusfile
  - email: [ops@acme.com, oncall@acme.com]
    smtp: smtps://alerts%40acme.com:${SMTP_PASSWORD}@smtp.acme.com
    from: Acme Status <alerts@acme.com>   # optional
```

For email, `smtp` is your mail server as a URL: `smtps://` for port 465, `smtp://` for 587 (upgraded to TLS when the server supports it). Encode an `@` in the username as `%40`.

Send some alerts only to some channels with `monitors:`, using monitor names, ids or groups:

```yaml
alerts:
  - discord: ${DISCORD_WEBHOOK}                # everything
  - email: dba@acme.com
    smtp: ${SMTP_URL}
    monitors: [Database, Backups]              # only these
```

For long outages, add `remind: 1h` at the top of the config (or on a monitor) to get a "still down" message every hour until it's fixed.

Run `statusfile test-alert` to send a test message to every channel and see which ones work.

The `webhook` channel posts JSON like this:

```json
{
  "kind": "down",
  "monitor": { "id": "api", "name": "API", "type": "http", "target": "https://api.acme.com" },
  "message": "HTTP 503 Service Unavailable",
  "at": 1764862800000,
  "title": "API is down",
  "text": "HTTP 503 Service Unavailable"
}
```

## Heartbeats

For backups, cron jobs and anything else that should run on a schedule. Add a heartbeat monitor:

```yaml
  - name: Nightly backup
    heartbeat: 24h
```

Then have the job call its ping URL when it finishes:

```bash
./backup.sh && curl -fsS http://your-server:3000/ping/nightly-backup
```

If the ping doesn't arrive within 24 hours (plus the grace period), you get an alert. Call `/ping/nightly-backup/fail` to report a failure right away.

## Maintenance windows

Planned work shouldn't page anyone or ruin your uptime numbers. During a maintenance window the affected monitors show "Maintenance" in blue, no alerts go out, and nothing is counted towards uptime. Upcoming windows in the next 7 days are listed on the status page.

```yaml
timezone: Europe/London

maintenance:
  - name: Database upgrade
    monitors: [API, Database]        # names, ids or group names. Leave out for everything
    start: 2026-12-10 02:00
    duration: 1h                     # or end: 2026-12-10 03:00

  - name: Weekly restart
    every: sunday 03:00              # or "daily 04:30"
    duration: 15m
```

## Notices

Post an update for your users by adding it to the config. It shows up under the status banner as soon as you save.

```yaml
notices:
  - title: Some customers are seeing slow logins
    message: We've found the cause and a fix is rolling out.
    level: warning                   # info, warning or critical
    date: Updated 14:20 UTC          # optional, shown as written
```

Delete it again when you're done.

## Incident notes

Every outage is recorded automatically. To explain one to your users, add a note and it shows under the incident on the page, in the day view and in the RSS feed:

```yaml
incidents:
  - monitor: API
    note: A config change overloaded the database. We rolled it back at 14:20.
  - monitor: API
    date: 2026-11-22                 # the day it started. Leave out for the latest one
    note: Our hosting provider had a network outage.
```

For a longer outage, post updates as you go. They show as a timeline under the incident, newest first:

```yaml
incidents:
  - monitor: API
    updates:
      - { status: investigating, at: "14:02", text: Requests are failing. We're looking into it. }
      - { status: identified, at: "14:09", text: A bad config change. Rolling it back. }
      - { status: resolved, at: "14:20", text: Everything is back to normal. }
```

The statuses are `investigating`, `identified`, `monitoring`, `resolved` and `update`. `at` is optional and shown as written.

## Email subscriptions

Visitors can subscribe to get an email when something goes down and again when it's fixed. Turn it on with your mail server and the page's public `url`:

```yaml
url: https://status.acme.com
subscriptions:
  smtp: smtps://user:${SMTP_PASSWORD}@smtp.acme.com
  from: status@acme.com
```

A sign up box appears at the bottom of the page. Subscribers confirm by email first, every email has an unsubscribe link (and the header Gmail and Apple Mail use for their one click unsubscribe button), and unconfirmed sign ups are dropped after two days. Only public monitors send emails, and statuses you set by hand don't.

Subscribers are kept in the data file, next to your history.

## More status pages

The main page at `/` shows every public monitor. Add more pages for other audiences, like an internal page that also shows private monitors, optionally behind a password.

```yaml
pages:
  - path: internal                   # served at /internal
    title: Acme internal status
    monitors: [Backend, Billing database]   # leave out to show every monitor
    password: ${INTERNAL_PASSWORD}
```

The browser asks for the password (any username works).

## Checking from more than one place

If your server's own network has a hiccup, every monitor looks down at once. To rule that out, run an agent on a second machine somewhere else:

```bash
statusfile agent --token some-long-secret        # listens on port 3001
```

Then tell your main statusfile about it:

```yaml
locations:
  - name: Frankfurt
    url: http://fra.acme.com:3001
    token: ${AGENT_TOKEN}
```

Now when a check fails, statusfile asks the agents to try the same thing. If any of them gets through, the monitor is marked degraded with a note like "HTTP 503 from here, but reachable from Frankfurt" instead of down. Agents don't need a config file and don't store anything.

## Prometheus

Turn on metrics with `metrics: true`, or `metrics: { token: ... }` to require `Authorization: Bearer <token>`. `/metrics` then serves `statusfile_up`, `statusfile_status`, `statusfile_response_seconds` and `statusfile_uptime_ratio` for every monitor, private ones included. `ssl` monitors also get `statusfile_ssl_expiry_days`, the days left on the certificate (negative once it has expired), so you can alert on it from Prometheus.

## Embedding

Show your status on another site with an iframe. It links to the status page and refreshes itself every minute:

```html
<iframe src="https://status.acme.com/embed" height="36" width="300" style="border:0"></iframe>
```

Add `?theme=dark` for light text on dark backgrounds.

## Custom styling

Point `css` at a stylesheet to change anything on the page. The colours are CSS variables, so most themes are a few lines:

```css
:root {
    --up: #0a7cff;
    --radius: 4px;
}
```

## Badges and API

Show a live badge in any README:

```markdown
![API](https://status.acme.com/badge/api.svg)
![Uptime](https://status.acme.com/badge/api.svg?metric=uptime)
```

| Endpoint | Returns |
| --- | --- |
| `GET /api/status` | Everything on the status page as JSON (CORS enabled) |
| `GET /api/health` | `{"ok": true}` for your own health checks |
| `GET /badge/<id>.svg` | Status badge. Add `?metric=uptime` for 30 day uptime |
| `GET /api/status/<page>` | Same for an extra page |
| `GET /metrics` | Prometheus metrics, when turned on |
| `GET /feed.xml` | RSS feed of incidents, so people can subscribe |
| `GET` or `POST /ping/<id>` | Heartbeat check in. Add `/fail` to report a failure |
| `GET /embed` | Small status widget for iframes |
| `POST /api/subscribe` | `{"email": "..."}` signs someone up for emails, when turned on |

Link straight to a monitor's details with `https://status.acme.com/#<id>`. On the page, click or tap any day in the 90 day history to see what happened that day.

## Docker

```bash
docker build -t statusfile .
docker run -d -p 3000:3000 -v ./statusfile:/data --name statusfile statusfile
```

The config is read from `/data/statusfile.yml` and created with examples if it doesn't exist. History is saved next to it.

## Development

```bash
npm install
npm test
```

## License

MIT
