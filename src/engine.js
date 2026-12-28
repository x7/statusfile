import { probe, heartbeatResult } from "./checks/index.js";
import { sendAlerts } from "./alerts.js";
import { summarize, overallStatus, groupMonitors, isBad } from "./stats.js";
import { formatMs } from "./shared/format.js";
import { windowFor, isActive, zonedParts } from "./schedule.js";
import { confirmElsewhere } from "./locations.js";
import { Subscriptions } from "./subscribers.js";

const HEARTBEAT_TICK = 15000;
const MAX_STAGGER = 5000;
const UPCOMING = 7 * 24 * 60 * 60 * 1000;
const PUBLIC_EVENTS = ["down", "degraded", "up"];

export class Engine {
    constructor(config, store, { log = () => {}, notify = sendAlerts } = {}) {
        this.config = config;
        this.store = store;
        this.log = log;
        this.notify = notify;
        this.subscriptions = new Subscriptions(this);
        this.timers = new Map();
        this.generation = 0;
    }

    start() {
        const gen = ++this.generation;
        this.config.monitors.forEach((monitor, idx) => {
            this.schedule(monitor, gen, Math.min(idx * 150, MAX_STAGGER));
        });
    }

    stop() {
        for(const timer of this.timers.values()) {
            clearTimeout(timer);
        }

        this.timers.clear();
        this.generation++;
    }

    reload(config) {
        this.stop();
        this.config = config;
        this.start();
    }

    schedule(monitor, gen, delay) {
        const timer = setTimeout(async () => {
            await this.run(monitor, gen);
            if(gen === this.generation) {
                this.schedule(monitor, gen, nextDelay(monitor));
            }
        }, delay);

        this.timers.set(monitor.id, timer);
    }

    async run(monitor, gen = this.generation) {
        const result = await this.check(monitor);
        if(gen !== this.generation) {
            return null;
        }

        this.apply(monitor, result);

        return result;
    }

    async check(monitor) {
        if(monitor.manual) {
            return { held: monitor.manual.status, message: monitor.manual.message };
        }

        const maintenance = this.maintenanceFor(monitor.id);
        if(maintenance) {
            return { held: "maintenance", message: maintenance.name };
        }

        if(monitor.type === "heartbeat") {
            return heartbeatResult(monitor, this.store.monitor(monitor.id));
        }

        const result = await probe(monitor);
        if(result.ok || !this.config.locations.length) {
            return result;
        }

        return confirmElsewhere(monitor, result, this.config.locations);
    }

    maintenanceFor(id, now = Date.now()) {
        return this.config.maintenance.find(item => item.monitors.includes(id) && isActive(windowFor(item, now), now));
    }

    apply(monitor, result, now = Date.now()) {
        if(result.pending) {
            return;
        }

        const state = this.store.monitor(monitor.id);
        if(result.held) {
            this.hold(monitor, state, result.held, result.message, now);
            return;
        }

        const outcome = evaluate(monitor, result);

        state.failStreak = outcome.ok ? 0 : state.failStreak + 1;
        state.lastCheck = { at: now, ok: outcome.ok, ms: outcome.ms ?? null, message: outcome.message };

        if(outcome.expires) {
            state.certExpires = outcome.expires;
        }

        const status = nextStatus(monitor, state, outcome);
        if(status !== "pending") {
            this.store.record(monitor.id, now, outcome.ms, status);
        }

        if(status !== state.status) {
            this.transition(monitor, state, status, outcome.message, now);
            return;
        }

        const told = toldAbout(state);
        if(isBad(status) && told?.kind !== status) {
            // Nobody has heard about this one, because the status was set by hand before the checks took over.
            if(outcome.ok || state.failStreak > monitor.retries) {
                state.told = { kind: status, at: now };
                state.remindedAt = now;
                this.announce(monitor, status, told, outcome.message, now, now - state.since);
            }

            return;
        }

        this.maybeRemind(monitor, state, outcome.message, now);
    }

    maybeRemind(monitor, state, message, now) {
        const last = state.remindedAt ?? state.since;
        if(state.status !== "down" || !monitor.remind || now - last < monitor.remind) {
            return;
        }

        state.remindedAt = now;
        state.told ??= { kind: "down", at: state.since };
        this.alert(monitor, "reminder", message, now, now - state.since);
    }

    hold(monitor, state, status, message, now) {
        state.failStreak = 0;
        state.lastCheck = { at: now, ok: status !== "down", ms: null, message };

        if(status !== "maintenance") {
            this.store.record(monitor.id, now, null, status);
        }

        if(state.status !== status) {
            this.transition(monitor, state, status, message, now, true);
        }
    }

    transition(monitor, state, status, message, now, quiet = false) {
        const prev = state.status;
        const duration = now - state.since;
        const told = toldAbout(state);
        const kind = quiet ? null : alertKind(told, status);

        state.told = nextTold(told, status, quiet, now);
        state.status = status;
        state.since = now;
        state.remindedAt = null;

        if(isBad(prev)) {
            this.store.closeIncident(monitor.id, now);
        }

        if(isBad(status)) {
            this.store.openIncident(monitor, status, message, now);
        }

        this.log({ monitor, status, prev, message, duration });

        if(kind) {
            this.announce(monitor, kind, told, message, now, kind === "up" ? now - told.at : duration);
        }
    }

    announce(monitor, kind, told, message, now, duration) {
        this.alert(monitor, kind, message, now, duration);

        if(monitor.public && PUBLIC_EVENTS.includes(kind)) {
            this.subscriptions.broadcast({ kind, prev: told?.kind, monitor, message, duration });
        }
    }

    alert(monitor, kind, message, now, duration) {
        if(!monitor.alerts || !this.config.alerts.length) {
            return;
        }

        const target = { id: monitor.id, name: monitor.name, type: monitor.type, target: monitor.target };
        this.notify(this.config, { kind, monitor: target, message, at: now, duration }, this.log);
    }

    ping(id, { ok = true, token = null } = {}) {
        const monitor = this.config.monitors.find(m => m.id === id && m.type === "heartbeat");
        if(!monitor) {
            return { status: 404, error: `no heartbeat monitor called "${id}"` };
        }

        if(monitor.token && token !== monitor.token) {
            return { status: 403, error: "wrong or missing token" };
        }

        this.store.monitor(id).lastPing = { at: Date.now(), ok };
        this.store.dirty = true;
        this.run(monitor);

        return { status: 200 };
    }

    page(path) {
        if(!path) {
            return { path: "", title: this.config.title, description: this.config.description, monitors: null, password: null };
        }

        return this.config.pages.find(page => page.path === path) ?? null;
    }

    snapshot(page = this.page(""), now = Date.now()) {
        const visible = this.config.monitors.filter(m => page.monitors ? page.monitors.includes(m.id) : m.public);
        const ids = new Set(visible.map(m => m.id));
        const names = new Map(visible.map(m => [m.id, m.name]));
        const incidents = this.incidents().filter(item => ids.has(item.monitor));
        const monitors = visible.map(m => summarize(m, this.store.monitor(m.id), now, incidents));

        return {
            title: page.title ?? this.config.title,
            description: page.description ?? this.config.description,
            logo: this.config.logo?.url ?? null,
            homepage: this.config.homepage,
            language: this.config.language,
            subscribe: Boolean(this.config.subscriptions) && !page.path,
            status: overallStatus(monitors),
            now,
            notices: this.config.notices,
            maintenance: this.upcomingMaintenance(names, now),
            groups: groupMonitors(monitors, visible),
            incidents: incidents.slice(0, 20),
        };
    }

    incidents() {
        const latest = new Map();
        for(const item of this.store.incidents()) {
            if(!latest.has(item.monitor)) {
                latest.set(item.monitor, item);
            }
        }

        return this.store.incidents().map((item) => {
            const match = this.noteFor(item, latest.get(item.monitor) === item);

            return { ...item, note: match?.note ?? null, updates: match?.updates ?? [] };
        });
    }

    noteFor(item, isLatest) {
        const day = () => {
            const p = zonedParts(item.start, this.config.timezone);

            return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
        };
        const match = this.config.incidentNotes.find(n => n.monitor === item.monitor && (n.date ? n.date === day() : isLatest));

        return match ?? null;
    }

    upcomingMaintenance(names, now) {
        const out = [];
        for(const item of this.config.maintenance) {
            const window = windowFor(item, now);
            const affected = item.monitors.filter(id => names.has(id)).map(id => names.get(id));

            if(window && affected.length && window.start - now < UPCOMING) {
                out.push({ name: item.name, start: window.start, end: window.end, active: isActive(window, now), monitors: affected });
            }
        }

        return out.sort((a, b) => a.start - b.start);
    }

    summaries(now = Date.now()) {
        return this.config.monitors.map(m => ({ monitor: m, summary: summarize(m, this.store.monitor(m.id), now) }));
    }

    find(id) {
        const monitor = this.config.monitors.find(m => m.id === id && m.public);
        if(!monitor) {
            return null;
        }

        return summarize(monitor, this.store.monitor(id));
    }
}

export function evaluate(monitor, result) {
    if(!result.ok || !monitor.slow || result.ms <= monitor.slow) {
        return result;
    }

    return { ...result, degraded: true, message: `slow response (${formatMs(result.ms)})` };
}

function nextStatus(monitor, state, outcome) {
    if(outcome.ok) {
        return outcome.degraded ? "degraded" : "up";
    }

    if(state.failStreak > monitor.retries) {
        return "down";
    }

    return state.status === "maintenance" ? "pending" : state.status;
}

// What people were last alerted about. Data files from before this was kept only have the status to go by.
function toldAbout(state) {
    return state.told === undefined && isBad(state.status) ? { kind: state.status, at: state.since } : state.told ?? null;
}

function alertKind(told, status) {
    if(isBad(status)) {
        return status;
    }

    return status === "up" && told ? "up" : null;
}

function nextTold(told, status, quiet, now) {
    if(status === "up") {
        return null;
    }

    return isBad(status) && !quiet ? { kind: status, at: now } : told;
}

function nextDelay(monitor) {
    if(monitor.type === "heartbeat") {
        return Math.min(monitor.interval, HEARTBEAT_TICK);
    }

    return monitor.interval;
}
