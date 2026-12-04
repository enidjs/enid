// The tick container (ops/site-image/README.md): POST the site's /_enid/tick now, then every 60
// seconds. One process for the container's life, so it stays inside the tick's small limits. A
// failed tick is logged and the next one runs anyway; the secret is never logged.
const { fetch, AbortSignal, setInterval } = globalThis;
const url = process.env.ENID_TICK_URL;
const secret = process.env.ENID_TICK_SECRET;
if (!url || !secret) {
  console.error("Set ENID_TICK_URL and ENID_TICK_SECRET.");
  process.exit(2);
}

let running = false;
let accepted = false;
const tick = async () => {
  if (running) return; // A slow tick is still going: skip this one rather than pile up.
  running = true;
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "x-enid-tick-secret": secret },
      redirect: "error",
      signal: AbortSignal.timeout(55_000),
    });
    if (!r.ok) console.error(`tick: the site answered ${r.status}`);
    else if (!accepted) {
      // Once, so the log shows the loop works; later ticks are logged only when they fail.
      accepted = true;
      console.log("tick: accepted");
    }
    await r.body?.cancel();
  } catch (e) {
    console.error(`tick: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    running = false;
  }
};

void tick();
setInterval(() => void tick(), 60_000);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
