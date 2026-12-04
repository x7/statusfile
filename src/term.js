const enabled = process.stdout.isTTY && !process.env.NO_COLOR;

const paint = code => text => enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text);

export const c = {
    bold: paint(1),
    dim: paint(2),
    red: paint(31),
    green: paint(32),
    yellow: paint(33),
    cyan: paint(36),
};

export const MARKS = {
    up: c.green("●"),
    degraded: c.yellow("●"),
    down: c.red("●"),
    maintenance: c.cyan("◆"),
    pending: c.dim("○"),
};

export const STATUS_TEXT = {
    up: "is up",
    degraded: "is degraded",
    down: "is down",
    maintenance: "is under maintenance",
    pending: "is waiting",
};

export function clock(ts = Date.now()) {
    return c.dim(new Date(ts).toTimeString().slice(0, 8));
}

export function pad(text, width) {
    const visible = String(text).replace(/\x1b\[\d+m/g, "");

    return text + " ".repeat(Math.max(0, width - visible.length));
}
