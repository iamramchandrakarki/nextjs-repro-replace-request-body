import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const NEXT_BIN = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
const TRIALS = 3;
const RESETS_PER_TRIAL = 40;
const BODY = JSON.stringify({ probe: "body-replay" });

// Sends a complete POST body, waits 5ms, then sends a TCP RST while the
// route handler is still inside its 250ms delay (before request.json()).
async function resetCompletePost(port) {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  socket.on("error", () => {});
  await once(socket, "connect");
  const headers = [
    "POST /api/slow HTTP/1.1",
    `Host: 127.0.0.1:${port}`,
    "Origin: http://127.0.0.1:" + port,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(BODY)}`,
    "Connection: keep-alive",
    "",
    "",
  ].join("\r\n");
  await new Promise((resolve, reject) =>
    socket.write(headers + BODY, (err) => (err ? reject(err) : resolve())),
  );
  await delay(5);
  socket.resetAndDestroy();
}

async function runTrial(trial) {
  // Run `next dev` on an OS-assigned port in its own process group so we can
  // always clean up `next dev` and its `next-server` child.
  const child = spawn(
    process.execPath,
    [NEXT_BIN, "dev", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: ROOT,
      detached: true,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const completed = once(child, "exit");
  const exited = () => child.exitCode !== null || child.signalCode !== null;

  try {
    let port;
    const deadline = Date.now() + 60_000;
    while (!port) {
      if (exited()) throw new Error(`next dev exited during startup:\n${output}`);
      const match = /- Local:\s+http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/.exec(output);
      if (match) {
        port = Number(match[1]);
        break;
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for next dev:\n${output}`);
      await delay(50);
    }

    // Warm up /api/slow (compiles the route in dev and exercises finalize()).
    const warm = await fetch(`http://127.0.0.1:${port}/api/slow`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: BODY,
    });
    await warm.arrayBuffer();

    let resetsSent = 0;
    for (let i = 0; i < RESETS_PER_TRIAL; i++) {
      try {
        await resetCompletePost(port);
        resetsSent++;
      } catch {
        break;
      }
    }

    await delay(200);
    let healthy = false;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(3000),
      });
      healthy = res.status === 200;
      await res.arrayBuffer();
    } catch {
      healthy = false;
    }

    if (!healthy) {
      // eslint-disable-next-line no-control-regex
      const clean = output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
      const idx = clean.indexOf("uncaughtException:");
      const snippet = (idx !== -1 ? clean.slice(idx, idx + 1200) : clean.slice(-1500)).trim();
      console.log(
        `Trial ${trial}: BUG REPRODUCED - server crashed after ${resetsSent}/${RESETS_PER_TRIAL} resets ` +
          `(exitCode=${child.exitCode}, signal=${child.signalCode})`,
      );
      console.log("--- server output tail ---\n" + snippet.trim() + "\n--------------------------");
      return false;
    }

    // Self-check: prove the fail-fast uncaughtException policy IS active in this
    // process (an intentional uncaught error on a timer still exits with 70).
    // Next.js's built-in default handler only logs and keeps running, so this
    // policy mirrors real apps (e.g. LibreDB Studio) and surfaces the bug.
    await fetch(`http://127.0.0.1:${port}/api/uncaught`).then((r) => r.arrayBuffer()).catch(() => {});
    const result = await Promise.race([completed, delay(4000, "timeout")]);
    const exited70 = Array.isArray(result) && result[0] === 70;

    console.log(
      `Trial ${trial}: SURVIVED all ${RESETS_PER_TRIAL} client resets; ` +
        `exit-on-uncaught self-check (expected exit 70): ${exited70 ? "PASSED (exit 70)" : "FAILED"}`,
    );
    return exited70;
  } finally {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    await Promise.race([completed, delay(1200, "timeout")]);
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

let allSurvived = true;
for (let t = 1; t <= TRIALS; t++) {
  if (!(await runTrial(t))) allSurvived = false;
}

if (!allSurvived) {
  console.log(
    "\nBUG REPRODUCED: a client TCP reset after middleware/proxy body cloning crashed `next dev` with unhandled ECONNRESET.",
  );
  process.exit(1);
}

console.log(
  `\nOK: next dev survived all ${TRIALS} trials (${RESETS_PER_TRIAL} resets each) and the fail-fast exit policy stayed active.`,
);
process.exit(0);
