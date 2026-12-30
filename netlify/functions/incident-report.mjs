import { flushDueRetries, processIncident, redactText } from "./_lib/incident-core.mjs";

const MAX_BODY_BYTES = 16_384;

const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
};

function respond(statusCode, payload) {
  return { statusCode, headers, body: JSON.stringify(payload) };
}

/**
 * Receives sanitized client-side incident & security signals and dispatches
 * server-side alert emails to the configured production address.
 * Never accepts credentials, cookies or raw request/response bodies.
 */
export const handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return respond(405, { ok: false, error: "Method not allowed. Use POST." });
  }

  const raw = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : (event.body || "");
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return respond(413, { ok: false, error: "Incident payload is too large." });
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return respond(400, { ok: false, error: "Incident payload must be valid JSON." });
  }

  try {
    // Retry any previously failed email deliveries on this invocation.
    await flushDueRetries(process.env, globalThis.fetch);
    const result = await processIncident(parsed, event, process.env, globalThis.fetch);
    if (!result.ok) return respond(result.statusCode || 400, { ok: false, error: result.error });
    return respond(202, result);
  } catch (error) {
    console.error("[AquaGridIncident] Ingestion error:", redactText(error?.message || "unknown", process.env));
    return respond(202, { ok: true, degraded: true });
  }
};
