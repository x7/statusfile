const UNITS = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
};

const STEPS = [["d", 86400], ["h", 3600], ["m", 60], ["s", 1]];

export function parseDuration(value) {
    if(typeof value === "number" && value >= 0) {
        return Math.round(value * 1000);
    }

    const match = String(value).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/);
    if(!match) {
        throw new Error(`"${value}" isn't a valid duration (try 30s, 5m, 2h or 7d)`);
    }

    return Math.round(Number(match[1]) * UNITS[match[2] || "s"]);
}

export function formatDuration(ms) {
    let left = Math.max(0, Math.round(ms / 1000));
    const parts = [];

    for(const [unit, size] of STEPS) {
        const n = Math.floor(left / size);
        left -= n * size;

        if(n > 0 || parts.length) {
            parts.push(`${n}${unit}`);
        }
    }

    return parts.slice(0, 2).filter(p => !p.startsWith("0")).join(" ") || "0s";
}

export function formatAgo(ts, now = Date.now()) {
    if(now - ts < 5000) {
        return "just now";
    }

    return `${formatDuration(now - ts)} ago`;
}

export function formatMs(ms) {
    if(ms === null || ms === undefined) {
        return "–";
    }

    if(ms >= 1000) {
        return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)}s`;
    }

    return `${Math.round(ms)}ms`;
}

export function formatPercent(ratio) {
    if(ratio === null || ratio === undefined) {
        return "–";
    }

    if(ratio >= 1) {
        return "100%";
    }

    const pct = Math.floor(ratio * 10000 + 1e-9) / 100;

    return `${pct.toFixed(2)}%`;
}

export function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
}

export function incidentTitle(item, t) {
    return t(`incident.${item.kind}.${item.end ? "past" : "now"}`, { name: item.name });
}
