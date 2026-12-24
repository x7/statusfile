import fs from "node:fs";
import path from "node:path";

const DAY = 24 * 60 * 60 * 1000;
const MAX_CHECKS = 3000;
const MAX_INCIDENTS = 200;

export const HISTORY_DAYS = 90;
export const STATUS_CODE = { down: 0, degraded: 1, up: 2 };

export function dayKey(ts) {
    return new Date(ts).toISOString().slice(0, 10);
}

export class Store {
    constructor(file, warn = console.warn) {
        this.file = file;
        this.warn = warn;
        this.data = file ? readData(file, warn) : emptyData();
        this.dirty = false;
        this.saveFailed = false;
    }

    monitor(id) {
        this.data.monitors[id] ??= {
            status: "pending",
            since: Date.now(),
            created: Date.now(),
            failStreak: 0,
            lastCheck: null,
            lastPing: null,
            told: null,
            checks: [],
            days: {},
        };

        return this.data.monitors[id];
    }

    record(id, at, ms, status) {
        const state = this.monitor(id);
        state.checks.push([at, ms ?? null, STATUS_CODE[status]]);

        while(state.checks.length > MAX_CHECKS || state.checks[0][0] < at - DAY) {
            state.checks.shift();
        }

        const day = state.days[dayKey(at)] ??= [0, 0, 0];
        day[0]++;
        day[1] += status === "up" ? 1 : 0;
        day[2] += status === "degraded" ? 1 : 0;
        this.dirty = true;
    }

    openIncident(monitor, kind, message, at) {
        this.data.incidents.unshift({ monitor: monitor.id, name: monitor.name, kind, message, start: at, end: null });
        this.data.incidents.length = Math.min(this.data.incidents.length, MAX_INCIDENTS);
        this.dirty = true;
    }

    closeIncident(id, at) {
        const open = this.data.incidents.find(item => item.monitor === id && !item.end);
        if(open) {
            open.end = at;
            this.dirty = true;
        }
    }

    incidents() {
        return this.data.incidents;
    }

    prune(now = Date.now()) {
        const oldest = dayKey(now - HISTORY_DAYS * DAY);
        for(const state of Object.values(this.data.monitors)) {
            state.days = Object.fromEntries(Object.entries(state.days).filter(([key]) => key >= oldest));
        }

        this.data.incidents = this.data.incidents.filter(item => !item.end || item.end > now - HISTORY_DAYS * DAY);
    }

    save() {
        if(!this.file || !this.dirty) {
            return;
        }

        this.prune();

        try {
            writeData(this.file, this.data);
            this.dirty = false;
            this.saveFailed = false;
        } catch(err) {
            if(!this.saveFailed) {
                this.warn(`couldn't save ${this.file} (${err.message}). Still monitoring, and trying again until it works.`);
            }

            this.saveFailed = true;
        }
    }

    autosave(every = 15000) {
        setInterval(() => this.save(), every).unref();
    }
}

function emptyData() {
    return { version: 1, monitors: {}, incidents: [] };
}

function writeData(file, data) {
    const tmp = `${file}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
}

function readData(file, warn) {
    if(!fs.existsSync(file)) {
        return emptyData();
    }

    try {
        return { ...emptyData(), ...JSON.parse(fs.readFileSync(file, "utf8")) };
    } catch(err) {
        const backup = `${file}.broken-${Date.now()}`;
        fs.renameSync(file, backup);
        warn(`couldn't read ${file} (${err.message}). Moved it to ${backup} and started fresh.`);

        return emptyData();
    }
}
