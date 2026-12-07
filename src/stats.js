import { dayKey, HISTORY_DAYS } from "./store.js";

const DAY = 24 * 60 * 60 * 1000;
const CHART_POINTS = 120;
const BAD = ["down", "degraded"];

const MAX_INCIDENTS = 30;

export function summarize(monitor, state, now = Date.now(), incidents = []) {
    const days = lastDays(state.days, now);

    return {
        id: monitor.id,
        name: monitor.name,
        type: monitor.type,
        link: monitor.link,
        status: state.status,
        since: state.since,
        message: state.lastCheck?.message ?? null,
        checkedAt: state.lastCheck?.at ?? null,
        ms: state.lastCheck?.ms ?? null,
        certExpires: state.certExpires ?? null,
        uptime: {
            day: uptime(days.slice(-1)),
            month: uptime(days.slice(-30)),
            quarter: uptime(days),
        },
        days,
        chart: compress(state.checks.filter(check => check[0] > now - DAY)),
        incidents: incidents.filter(item => item.monitor === monitor.id).slice(0, MAX_INCIDENTS),
    };
}

export function overallStatus(monitors) {
    const active = monitors.filter(m => m.status !== "pending");
    const down = active.filter(m => m.status === "down").length;

    if(!active.length) {
        return "pending";
    }

    if(down && down === active.length) {
        return "major";
    }

    if(down) {
        return "partial";
    }

    if(active.some(m => m.status === "degraded")) {
        return "degraded";
    }

    return active.some(m => m.status === "maintenance") ? "maintenance" : "up";
}

export function groupMonitors(monitors, configs) {
    const groups = new Map();
    monitors.forEach((monitor, idx) => {
        const name = configs[idx].group;
        if(!groups.has(name)) {
            groups.set(name, []);
        }

        groups.get(name).push(monitor);
    });

    return [...groups].map(([name, items]) => ({ name, monitors: items }));
}

export function isBad(status) {
    return BAD.includes(status);
}

function lastDays(stats, now) {
    const out = [];
    for(let i = HISTORY_DAYS - 1; i >= 0; i--) {
        const key = dayKey(now - i * DAY);
        out.push([key, ...(stats[key] ?? [0, 0, 0])]);
    }

    return out;
}

function uptime(days) {
    let total = 0;
    let good = 0;

    for(const [, count, up, degraded] of days) {
        total += count;
        good += up + degraded;
    }

    return total ? good / total : null;
}

function compress(checks) {
    if(checks.length <= CHART_POINTS) {
        return checks;
    }

    const size = Math.ceil(checks.length / CHART_POINTS);
    const out = [];

    for(let i = 0; i < checks.length; i += size) {
        const chunk = checks.slice(i, i + size);
        const times = chunk.map(c => c[1]).filter(ms => ms !== null);
        const avg = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null;
        out.push([chunk[0][0], avg, Math.min(...chunk.map(c => c[2]))]);
    }

    return out;
}
