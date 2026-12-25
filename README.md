# Reproduction: `replaceRequestBody` overwrites `IncomingMessage._destroy` and error listeners

Minimal reproduction on `next@16.6.0-canary.35` (based on the structure of Next.js's [`reproduction-template`](https://github.com/vercel/next.js/tree/canary/examples/reproduction-template)).

- Proposed fix: https://github.com/vercel/next.js/pull/103842
- Earlier report of the same root cause (closed by the bot for lacking a public repo link): https://github.com/vercel/next.js/issues/99278

## Root cause

When a request matches `proxy.ts` / `proxy.js` (or `middleware.ts` / `middleware.js`), Next.js buffers and replays the request body via `getCloneableBody(...).finalize()`, which calls `replaceRequestBody(req, bufferedStream)` in `packages/next/src/server/body-streams.ts`.

`replaceRequestBody` copies **every enumerable property** of the buffered `Readable` onto the original Node `IncomingMessage` (`req`). That:

1. Overwrites `req._destroy` with `Readable.prototype._destroy`, replacing `IncomingMessage.prototype._destroy`.
   Node's `IncomingMessage.prototype._destroy` intentionally suppresses `'error'` for client disconnects (`ECONNRESET: aborted`) unless an `'error'` listener is attached; `Readable.prototype._destroy` always passes `err` to `cb(err)`, which emits `'error'`.
2. Overwrites `req._events` / `req._eventsCount`, wiping `'error'` listeners that Next.js or user instrumentation attached to `req`.

When the client closes/resets the connection after `finalize()` while the route handler is still running, Node calls `req.destroy(ECONNRESET)` (`abortIncoming`). Because `req._destroy` is now the plain `Readable` one, `'error'` is emitted on `req` with no `'error'` listener and reaches `uncaughtException` (`Error [ECONNRESET]: aborted`).

Note: Next.js's built-in default `uncaughtException` handler only logs and keeps the process alive, which hides the crash in casual testing. This reproduction registers an explicit fail-fast `uncaughtException` handler (`process.exit(70)` in `exit-policy.js`, loaded from `instrumentation.js`), which is a standard production policy. The script also verifies via `/api/uncaught` that this handler genuinely exits with code `70` when an uncaught error occurs, so survival after client resets is not caused by a swallowed policy.

## Steps to reproduce

Requires Node.js 20.9+ (verified on Node 24).

```bash
npm ci
npm run repro
```

The script starts `next dev` on a free port, warms `/api/slow` (a POST route that waits 250 ms then reads `await request.json()`), and sends up to 40 complete POST requests that send a TCP RST 5 ms after the body. It runs 3 trials. After the resets it checks `GET /api/health`, and finally checks `GET /api/uncaught` to confirm the fail-fast handler still exits with code `70`.

### Current behavior (canary `16.6.0-canary.35`)

`next dev` crashes with an uncaught exception and exits with code `70` (the script exits with code `1` and prints `BUG REPRODUCED`):

```text
uncaughtException: Error: aborted
    at ignore-listed frames {
  code: 'ECONNRESET'
}
```

### Expected behavior

Client disconnects/resets are handled by `IncomingMessage.prototype._destroy` (and any attached `'error'` listeners stay attached). The server survives all resets, `/api/health` continues returning `200`, and the fail-fast self-check still exits with code `70` (`OK: next dev survived...`, exit code `0`).

### Confirming the fix (PR #103842)

In `packages/next/src/server/body-streams.ts`, `replaceRequestBody` skips copying `_destroy` (so `IncomingMessage.prototype._destroy` is kept) and re-attaches `error` listeners that were on `req` before overwriting `_events`. With that change applied to `node_modules/next/dist/server/body-streams.js`, `npm run repro` passes all 3 trials (12/12 runs survived in interleaved local A/B runs, while unpatched crashed 10/12 runs).
