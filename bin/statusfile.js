#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { loadConfig, ConfigError } from "../src/config.js";
import { Store } from "../src/store.js";
import { Engine, evaluate } from "../src/engine.js";
import { createServer, createAgentServer } from "../src/server.js";
import { probe } from "../src/checks/index.js";
import { isBad } from "../src/stats.js";
import { sendAlerts } from "../src/alerts.js";
import { VERSION } from "../src/version.js";
import { formatDuration, formatMs } from "../src/shared/format.js";
import { c, MARKS, STATUS_TEXT, clock, pad } from "../src/term.js";

const TEMPLATE = new URL("../statusfile.example.yml", import.meta.url);

const HELP = `
  ${c.bold("statusfile")} ${c.dim(`v${VERSION}`)}  uptime monitoring and a status page from one config file

  ${c.bold("Usage")}
    statusfile              start monitoring and serve the status page
    statusfile init         create a starter statusfile.yml in this folder
    statusfile check        run every monitor once and print the results
    statusfile test-alert   send a test message to every alert channel
    statusfile agent        check things on behalf of another statusfile server

  ${c.bold("Options")}
    -c, --config <file>     config file to use ${c.dim("(default: statusfile.yml, or $STATUSFILE_CONFIG)")}
    -p, --port <port>       port for the status page ${c.dim("(default: 3000, or $PORT)")}
    -t, --token <secret>    secret for agent mode ${c.dim("(or $STATUSFILE_AGENT_TOKEN)")}
    -h, --help              show this help
    -v, --version           show the version
`;

const COMMANDS = {
    start,
    init,
    check,
    "test-alert": testAlert,
    agent,
    help: () => console.log(HELP),
    version: () => console.log(VERSION),
};

const args = parseArgs(process.argv.slice(2));
const command = COMMANDS[args.command];

if(!command) {
    console.error(`\n  ${c.red("✗")} unknown command "${args.command}"`);
    console.log(HELP);
    process.exit(1);
}

await command(args);

function parseArgs(argv) {
    const out = { command: "start", positional: [], config: null, port: null, token: null };
    const flags = { "-h": "help", "--help": "help", "-v": "version", "--version": "version" };

    for(let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if(flags[arg]) {
            out.command = flags[arg];
            return out;
        }

        if(arg === "-c" || arg === "--config") {
            out.config = argv[++i];
            continue;
        }

        if(arg === "-p" || arg === "--port") {
            out.port = Number(argv[++i]);
            continue;
        }

        if(arg === "-t" || arg === "--token") {
            out.token = argv[++i];
            continue;
        }

        out.positional.push(arg);
    }

    out.command = out.positional[0] ?? "start";

    return out;
}

function configPath(args) {
    return path.resolve(args.config ?? process.env.STATUSFILE_CONFIG ?? "statusfile.yml");
}

function readConfig(file) {
    try {
        return loadConfig(file);
    } catch(err) {
        if(!(err instanceof ConfigError)) {
            throw err;
        }

        printProblems(err);
        process.exit(1);
    }
}

function printProblems(err) {
    console.error(`\n  ${c.red("✗")} ${c.bold(err.message)}\n`);
    for(const problem of err.problems) {
        console.error(`    ${c.dim("·")} ${problem.replace(/\n/g, "\n      ")}`);
    }

    console.error("");
}

async function start(args) {
    const file = configPath(args);
    if(!fs.existsSync(file)) {
        createStarter(file);
        console.log(`\n  ${c.green("✓")} No config found, so I created ${c.bold(file)} with a few examples. Edit it, changes apply live.`);
    }

    const config = readConfig(file);
    const port = args.port ?? Number(process.env.PORT || config.port);
    const store = new Store(config.dataFile, msg => console.warn(`  ${c.yellow("!")} ${msg}`));
    const engine = new Engine(config, store, { log: logEvent });
    const server = createServer(engine);

    listen(server, port, config.host, () => {
        printBanner(config, file, port);
        engine.start();
        store.autosave();
    });

    watchConfig(file, (next) => {
        engine.reload(next);
        console.log(`${clock()}  ${c.cyan("↻")} config reloaded, ${next.monitors.length} monitors`);
    });

    const shutdown = () => {
        engine.stop();
        store.save();
        process.exit(0);
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}

function listen(server, port, host, onReady) {
    server.on("error", (err) => {
        const hint = err.code === "EADDRINUSE" ? `port ${port} is already in use. Try --port ${port + 1}` : err.message;
        console.error(`\n  ${c.red("✗")} ${hint}\n`);
        process.exit(1);
    });

    server.listen(port, host, onReady);
}

function agent(args) {
    const token = args.token ?? process.env.STATUSFILE_AGENT_TOKEN;
    if(!token) {
        console.error(`\n  ${c.red("✗")} agent mode needs a secret: ${c.cyan("statusfile agent --token <secret>")}\n`);
        process.exit(1);
    }

    const port = args.port ?? Number(process.env.PORT || 3001);

    listen(createAgentServer(token), port, "0.0.0.0", () => {
        console.log("");
        console.log(`  ${c.bold("statusfile agent")} ${c.dim(`v${VERSION}`)}`);
        console.log("");
        console.log(`  Listening on port ${c.cyan(port)}. Add this server under ${c.bold("locations:")} in your main config,`);
        console.log(`  with the same token, and failures will be double checked from here.`);
        console.log("");
    });
}

function printBanner(config, file, port) {
    const host = config.host === "0.0.0.0" ? "localhost" : config.host;
    const alerts = config.alerts.length ? config.alerts.map(a => a.type).join(", ") : c.dim("none set up");

    console.log("");
    console.log(`  ${c.bold("statusfile")} ${c.dim(`v${VERSION}`)}`);
    console.log("");
    console.log(`  ${pad(c.dim("Status page"), 14)}${c.cyan(`http://${host}:${port}`)}`);
    console.log(`  ${pad(c.dim("Config"), 14)}${path.relative(process.cwd(), file) || file} ${c.dim("(edits apply live)")}`);
    console.log(`  ${pad(c.dim("Monitors"), 14)}${config.monitors.length}`);
    console.log(`  ${pad(c.dim("Alerts"), 14)}${alerts}`);

    if(config.pages.length) {
        console.log(`  ${pad(c.dim("Pages"), 14)}${config.pages.map(page => `/${page.path}`).join(", ")}`);
    }

    if(config.locations.length) {
        console.log(`  ${pad(c.dim("Locations"), 14)}${config.locations.map(loc => loc.name).join(", ")}`);
    }

    console.log("");
}

function logEvent(event) {
    if(event.alertFailed) {
        console.log(`${clock()}  ${c.red("✗")} ${event.alertFailed} alert failed: ${event.error}`);
        return;
    }

    const { monitor, status, prev, message } = event;
    const after = isBad(prev) ? c.dim(` after ${formatDuration(event.duration)}`) : "";
    const detail = message ? c.dim(`  ${message}`) : "";

    console.log(`${clock()}  ${MARKS[status]} ${c.bold(monitor.name)} ${STATUS_TEXT[status]}${after}${detail}`);
}

function watchConfig(file, onChange) {
    let last = fs.statSync(file).mtimeMs;

    fs.watchFile(file, { interval: 1000 }, (curr) => {
        if(!curr.mtimeMs || curr.mtimeMs === last) {
            return;
        }

        last = curr.mtimeMs;
        try {
            onChange(loadConfig(file));
        } catch(err) {
            if(!(err instanceof ConfigError)) {
                throw err;
            }

            // Fixing the permissions doesn't change the modified time, so don't skip that change.
            if(err.cause) {
                last = 0;
            }

            printProblems(err);
            console.error(`  ${c.dim("Kept the previous config running. Fix the file and save again.")}\n`);
        }
    });
}

function init(args) {
    const target = path.resolve(args.positional[1] ?? args.config ?? "statusfile.yml");
    if(fs.existsSync(target)) {
        console.error(`\n  ${c.red("✗")} ${path.basename(target)} already exists, not overwriting it.\n`);
        process.exit(1);
    }

    createStarter(target);

    console.log(`
  ${c.green("✓")} Created ${c.bold(path.relative(process.cwd(), target))}

  Next steps:
    1. Open it and swap the examples for your own sites
    2. ${c.cyan("statusfile check")}       make sure everything passes
    3. ${c.cyan("statusfile")}             start monitoring
`);
}

function createStarter(target) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(TEMPLATE, target);
}

async function check(args) {
    const config = readConfig(configPath(args));
    const active = config.monitors.filter(m => m.type !== "heartbeat");
    const results = await Promise.all(active.map(probe));
    const width = Math.max(...config.monitors.map(m => m.name.length), 8) + 2;
    let failed = 0;

    console.log("");
    for(const monitor of config.monitors) {
        const idx = active.indexOf(monitor);
        const row = idx === -1 ? heartbeatRow(monitor) : resultRow(monitor, results[idx]);
        failed += row.failed ? 1 : 0;
        console.log(`  ${row.mark}  ${pad(c.bold(monitor.name), width)}${pad(c.dim(monitor.type), 11)}${pad(row.time, 8)}${row.text}`);
    }

    const summary = failed ? c.red(`${failed} failing`) : c.green("all good");
    console.log(`\n  ${summary}${c.dim(`, ${config.monitors.length} monitors, ${config.alerts.length} alert channels`)}\n`);
    process.exit(failed ? 1 : 0);
}

function resultRow(monitor, raw) {
    if(monitor.manual) {
        return { mark: MARKS[monitor.manual.status], failed: false, time: "", text: c.dim(`set to ${monitor.manual.status} in the config`) };
    }

    const result = evaluate(monitor, raw);
    const mark = result.degraded ? MARKS.degraded : MARKS[result.ok ? "up" : "down"];

    return { mark, failed: !result.ok, time: formatMs(result.ms), text: c.dim(result.message) };
}

function heartbeatRow(monitor) {
    return { mark: MARKS.pending, failed: false, time: "", text: c.dim(`waits for pings at /ping/${monitor.id}`) };
}

async function testAlert(args) {
    const config = readConfig(configPath(args));
    if(!config.alerts.length) {
        console.log(`\n  No alerts set up yet. Add some under ${c.bold("alerts:")} in your config.\n`);
        process.exit(1);
    }

    const event = { kind: "test", monitor: { name: "statusfile" }, message: "", at: Date.now() };
    const results = await sendAlerts(config, event);

    console.log("");
    for(const result of results) {
        const detail = result.ok ? c.dim("sent") : c.red(result.error ?? "failed");
        console.log(`  ${result.ok ? c.green("✓") : c.red("✗")}  ${pad(result.alert.type, 10)}${detail}`);
    }

    console.log("");
    process.exit(results.every(r => r.ok) ? 0 : 1);
}
