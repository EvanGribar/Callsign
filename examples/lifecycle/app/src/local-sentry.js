// A tiny stand-in for `@sentry/node`, so this example needs no Sentry account and no network.
// It keeps the two calls an app makes (`init` and `captureException`) and the one hook Callsign
// uses (an integration's `processEvent(event, hint)`), then sends the event to the DSN as JSON.
// In a real app, replace this import with `import * as Sentry from "@sentry/node"`; nothing else changes.
let options = {};

export function init(opts) {
  options = opts;
}

export async function captureException(error) {
  let event = {
    exception: { values: [{ type: error?.name ?? "Error", value: String(error?.message ?? error) }] },
    release: options.release,
    environment: options.environment,
    tags: {},
  };
  for (const integration of options.integrations ?? []) {
    event = integration.processEvent?.(event, { originalException: error }) ?? event;
  }
  if (!options.dsn) return;
  try {
    await fetch(options.dsn, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(event) });
  } catch {
    // Reporting must never break the app.
  }
}
