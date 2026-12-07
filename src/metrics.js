const STATUSES = ["up", "degraded", "down", "maintenance", "pending"];
const WINDOWS = [["1d", "day"], ["30d", "month"], ["90d", "quarter"]];
const DAY = 24 * 60 * 60 * 1000;

export function renderMetrics(entries, now = Date.now()) {
    const known = entries.filter(e => ["up", "degraded", "down"].includes(e.summary.status));
    const timed = entries.filter(e => e.summary.ms !== null);
    const certs = entries.filter(e => e.summary.certExpires !== null);

    const blocks = [
        ["statusfile_up", "1 when the monitor is up or degraded, 0 when it is down",
            known.map(e => [labels(e.monitor), e.summary.status === "down" ? 0 : 1])],
        ["statusfile_status", "Current status of the monitor, one series per status",
            entries.flatMap(e => STATUSES.map(status => [labels(e.monitor, { status }), e.summary.status === status ? 1 : 0]))],
        ["statusfile_response_seconds", "Response time of the most recent check",
            timed.map(e => [labels(e.monitor), e.summary.ms / 1000])],
        ["statusfile_uptime_ratio", "Share of successful checks over the window",
            entries.flatMap(e => uptimeRows(e))],
        ["statusfile_ssl_expiry_days", "Days until the SSL certificate expires, negative once it has",
            certs.map(e => [labels(e.monitor), daysLeft(e.summary.certExpires, now)])],
    ];

    return blocks.map(([name, help, rows]) => [
        `# HELP ${name} ${help}`,
        `# TYPE ${name} gauge`,
        ...rows.map(([lbl, value]) => `${name}${lbl} ${value}`),
    ].join("\n")).join("\n\n") + "\n";
}

function uptimeRows(entry) {
    return WINDOWS
        .filter(([, key]) => entry.summary.uptime[key] !== null)
        .map(([window, key]) => [labels(entry.monitor, { window }), entry.summary.uptime[key]]);
}

function daysLeft(expires, now) {
    return Math.round((expires - now) / DAY * 100) / 100;
}

function labels(monitor, extra = {}) {
    const all = { id: monitor.id, name: monitor.name, group: monitor.group, type: monitor.type, ...extra };
    const body = Object.entries(all).map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(",");

    return `{${body}}`;
}

function escapeLabel(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\n/g, "\\n");
}
