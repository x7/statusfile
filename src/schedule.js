const DAY_MIN = 1440;
const WEEK_MIN = 7 * DAY_MIN;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const formatters = new Map();

export function isTimezone(name) {
    try {
        formatter(name);
        return true;
    } catch {
        return false;
    }
}

export function localTimezone() {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function zonedParts(ts, timeZone) {
    const parts = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ts)).map(p => [p.type, p.value]));

    return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour) % 24,
        minute: Number(parts.minute),
        weekday: SHORT_DAYS.indexOf(parts.weekday),
    };
}

export function parseWallTime(value, timeZone) {
    const match = String(value ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
    if(!match) {
        return null;
    }

    const [year, month, day, hour, minute] = match.slice(1).map(Number);
    const guess = Date.UTC(year, month - 1, day, hour, minute);
    const first = guess - offsetAt(guess, timeZone);

    return guess - offsetAt(first, timeZone);
}

export function parseEvery(text) {
    const match = String(text).trim().toLowerCase().match(/^([a-z]+)\s+(\d{1,2}):(\d{2})$/);
    if(!match) {
        return null;
    }

    const minute = Number(match[2]) * 60 + Number(match[3]);
    if(minute >= DAY_MIN) {
        return null;
    }

    if(match[1] === "daily") {
        return { period: DAY_MIN, offset: minute };
    }

    const day = WEEKDAYS.findIndex(name => match[1].length >= 3 && name.startsWith(match[1]));
    if(day === -1) {
        return null;
    }

    return { period: WEEK_MIN, offset: day * DAY_MIN + minute };
}

export function windowFor(item, now) {
    if(!item.every) {
        return item.end > now ? { start: item.start, end: item.end } : null;
    }

    const p = zonedParts(now, item.timezone);
    const { period, offset } = item.every;
    const current = (period === WEEK_MIN ? p.weekday * DAY_MIN : 0) + p.hour * 60 + p.minute;
    const since = (current - offset + period) % period;
    let wallStart = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - since * 60000;
    let start = wallToUtc(wallStart, item.timezone);

    // When the clocks go back the wall time just passed can come round again, so step until a window is still ahead.
    while(start + item.duration <= now) {
        wallStart += period * 60000;
        start = wallToUtc(wallStart, item.timezone);
    }

    return { start, end: start + item.duration };
}

export function isActive(window, now) {
    return Boolean(window) && window.start <= now && now < window.end;
}

// A wall time the clocks skip lands just after the gap, one they repeat takes the first pass.
function wallToUtc(wall, timeZone) {
    const before = wall - offsetAt(wall - DAY_MIN * 60000, timeZone);
    const after = wall - offsetAt(wall + DAY_MIN * 60000, timeZone);
    const fits = ts => wall - offsetAt(ts, timeZone) === ts;

    if(fits(before) && fits(after)) {
        return Math.min(before, after);
    }

    return fits(after) ? after : before;
}

function offsetAt(ts, timeZone) {
    const p = zonedParts(ts, timeZone);

    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ts / 60000) * 60000;
}

function formatter(timeZone) {
    if(!formatters.has(timeZone)) {
        formatters.set(timeZone, new Intl.DateTimeFormat("en-US", {
            timeZone,
            hourCycle: "h23",
            weekday: "short",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
        }));
    }

    return formatters.get(timeZone);
}
