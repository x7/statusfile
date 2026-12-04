import { CHECKS, probe } from "./checks/index.js";

const EXTRA_WAIT = 3000;

export async function confirmElsewhere(monitor, result, locations) {
    const answers = await Promise.allSettled(locations.map(location => askLocation(location, monitor)));
    const reachable = answers.map((answer, idx) => ({ location: locations[idx], answer: answer.value })).filter(item => item.answer?.ok);

    if(!reachable.length) {
        return result;
    }

    const names = reachable.map(item => item.location.name).join(", ");

    return {
        ok: true,
        degraded: true,
        ms: reachable[0].answer.ms ?? null,
        message: `${result.message} from here, but reachable from ${names}`,
    };
}

export async function runRemoteProbe(monitor) {
    if(!monitor || !CHECKS[monitor.type]) {
        return { status: 400, body: { error: `send a monitor with a type of ${Object.keys(CHECKS).join(", ")}` } };
    }

    return { status: 200, body: await probe(monitor) };
}

async function askLocation(location, monitor) {
    const res = await fetch(`${location.url}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${location.token}` },
        body: JSON.stringify({ monitor }),
        signal: AbortSignal.timeout(monitor.timeout + EXTRA_WAIT),
    });

    if(!res.ok) {
        throw new Error(`${location.name} answered HTTP ${res.status}`);
    }

    return res.json();
}
