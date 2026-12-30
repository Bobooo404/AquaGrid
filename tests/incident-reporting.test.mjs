import test from "node:test";
import assert from "node:assert/strict";
import {
  buildEmailContent,
  flushDueRetries,
  getAlertRecipient,
  processIncident,
  redactText,
  sanitizeDetails,
  sanitizeEndpoint,
} from "../netlify/functions/_lib/incident-core.mjs";
import { handler as incidentHandler } from "../netlify/functions/incident-report.mjs";
import { handler as proxyHandler } from "../netlify/functions/api-proxy.mjs";

const env = {
  RESEND_API_KEY: "re_test_SUPER_SECRET_KEY_12345",
  ALERT_EMAIL_FROM: "AquaGrid Monitoring <alerts@manurobotics.com>",
  ALERT_EMAIL_TO: "alerts@aquagrid.test",
};

function makeFetch(responses = []) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const next = responses.length > 1 ? responses.shift() : responses[0];
    if (next && next.status && next.status >= 400) {
      return { ok: false, status: next.status, text: async () => next.body || "" };
    }
    return { ok: true, status: 200, text: async () => "{}" };
  };
  return { fetchImpl, calls };
}

function makeEvent(body, extra = {}) {
  return {
    httpMethod: "POST",
    headers: {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0",
      "x-nf-client-connection-ip": "203.0.113.42",
      ...(extra.headers || {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...extra,
  };
}

const BASE_NOW = Date.parse("2026-12-30T10:00:00.000Z");

test("redacts secrets, tokens, passwords and sensitive query parameters", () => {
  const text = redactText(
    "password=SuperSecret99 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456 re_test_SUPER_SECRET_KEY_12345",
    env,
  );
  assert.equal(text.includes("SuperSecret99"), false);
  assert.equal(text.includes("re_test_SUPER_SECRET_KEY_12345"), false);
  assert.match(text, /Bearer \[REDACTED\]/);
  assert.match(text, /\[REDACTED\]/);

  const endpoint = sanitizeEndpoint(
    "https://server.manurobotics.com/auto_logs_2/api/get-state?endpoint=get-state&token=abc123&api_key=xyz",
    env,
  );
  assert.equal(endpoint, "https://server.manurobotics.com/auto_logs_2/api/get-state?endpoint=get-state");

  const details = sanitizeDetails({
    email: "user@aquagrid.io",
    password: "hunter2",
    authToken: "Bearer abc",
    nested: { apiSecret: "re_test_SUPER_SECRET_KEY_12345", ok: "safe" },
  }, env);
  assert.equal(details.password, "[REDACTED]");
  assert.equal(details.authToken, "[REDACTED]");
  assert.equal(details.nested.apiSecret, "[REDACTED]");
  assert.equal(details.nested.ok, "safe");
});

test("requires a valid ALERT_EMAIL_TO recipient without a fallback", () => {
  assert.equal(getAlertRecipient(env), env.ALERT_EMAIL_TO);
  assert.throws(() => getAlertRecipient({}), /ALERT_EMAIL_TO must be configured/);
  assert.throws(() => getAlertRecipient({ ALERT_EMAIL_TO: "not-an-email" }), /ALERT_EMAIL_TO must be configured/);
});

test("sends a complete sanitized alert email to the configured production address", async () => {
  const { fetchImpl, calls } = makeFetch();
  const result = await processIncident({
    eventType: "api_error",
    severity: "medium",
    accountId: "admin@aquagrid.io",
    timestamp: new Date(BASE_NOW).toISOString(),
    page: "buildings/MAJ101",
    action: "Refresh water state",
    message: "Request failed with status 404 password=doNotLog",
    endpoint: "/.netlify/functions/api-proxy?endpoint=get-state&token=secret123",
    httpStatus: 404,
    attempts: 2,
    device: { platform: "Win32", language: "en-US", online: true },
    details: { sessionToken: "xyz", note: "site layout missing" },
  }, makeEvent({}), env, fetchImpl, BASE_NOW);

  assert.equal(result.ok, true);
  assert.equal(result.emailSent, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  const email = JSON.parse(calls[0].options.body);
  assert.deepEqual(email.to, [env.ALERT_EMAIL_TO]);
  for (const expected of [
    "Account ID:       admin@aquagrid.io",
    "Affected page:    buildings/MAJ101",
    "Action performed: Refresh water state",
    "API endpoint:     /.netlify/functions/api-proxy?endpoint=get-state",
    "HTTP status:      404",
    "Number of attempts: 2",
    "Chrome/120.0",
    "Win32",
    "en-US",
  ]) {
    assert.ok(email.text.includes(expected), `Missing email field: ${expected}`);
  }
  assert.equal(email.text.includes("doNotLog"), false);
  assert.equal(email.text.includes("secret123"), false);
  assert.equal(email.text.includes("xyz"), false);
  assert.equal(email.subject.startsWith("[MEDIUM]"), true);
});

test("groups duplicate errors to prevent email spam and escalates on repeated occurrences", async () => {
  const { fetchImpl, calls } = makeFetch();
  const payload = {
    eventType: "device_communication",
    severity: "medium",
    accountId: "user@aquagrid.io",
    page: "dashboard",
    action: "Refresh water state",
    message: "Unable to reach the water state service",
    endpoint: "/.netlify/functions/api-proxy?endpoint=get-state",
    httpStatus: 502,
  };

  const first = await processIncident(payload, makeEvent({}), env, fetchImpl, BASE_NOW + 10_000);
  assert.equal(first.grouped, false);
  assert.equal(first.emailSent, true);

  const second = await processIncident(payload, makeEvent({}), env, fetchImpl, BASE_NOW + 20_000);
  assert.equal(second.grouped, true);
  assert.equal(second.emailSent, false);
  assert.equal(second.attempts, 2);

  const third = await processIncident(payload, makeEvent({}), env, fetchImpl, BASE_NOW + 30_000);
  assert.equal(third.grouped, true);
  assert.equal(third.emailSent, false);
  assert.equal(third.attempts, 3);
  assert.equal(calls.length, 1);
});

test("escalates repeated login failures and suspicious sign-ins to immediate critical alerts", async () => {
  const { fetchImpl, calls } = makeFetch();
  const fail = {
    eventType: "auth_failure",
    severity: "low",
    accountId: "target@aquagrid.io",
    page: "login",
    action: "sign-in",
    message: "Invalid email or password",
  };
  const results = [];
  for (let i = 0; i < 5; i += 1) {
    results.push(await processIncident(fail, makeEvent({ headers: { "x-nf-client-connection-ip": "198.51.100.7" } }),
      env, fetchImpl, BASE_NOW + 100_000 + i * 1_000));
  }
  // Failures 1 & 2 are silent; the 3rd sends the CRITICAL alert; 4th & 5th do not spam.
  assert.equal(results[0].emailSent, false);
  assert.equal(results[1].emailSent, false);
  assert.equal(results[2].severity, "critical");
  assert.equal(results[2].category, "repeated_login_failures");
  assert.equal(results[2].attempts, 3);
  assert.equal(results[2].emailSent, true);
  assert.equal(results[3].emailSent, false);
  assert.equal(results[4].emailSent, false);
  assert.equal(calls.length, 1);
  const alert = JSON.parse(calls[0].options.body);
  assert.ok(alert.subject.startsWith("[CRITICAL]"));
  assert.match(alert.text, /Number of attempts:\s+3 \(grouped duplicates: 3\)/);
  assert.match(alert.text, /Recent related activity \(3\)/);

  const beforeCalls = calls.length;
  const suspicious = await processIncident({
    eventType: "auth_success",
    severity: "low",
    accountId: "target@aquagrid.io",
    page: "login",
    action: "sign-in",
    message: "Successful sign-in",
    device: { userAgent: "UnusualBot/1.0" },
  }, makeEvent({ headers: { "x-nf-client-connection-ip": "198.51.100.99" } }),
  env, fetchImpl, BASE_NOW + 110_000);
  assert.equal(suspicious.severity, "critical");
  assert.equal(suspicious.emailSent, true);
  assert.equal(suspicious.category, "suspicious_sign_in");
  assert.ok(calls.length > beforeCalls);
});

test("retries failed email deliveries with backoff until delivered", async () => {
  const { fetchImpl, calls } = makeFetch([{ status: 503, body: "provider unavailable" }]);
  const result = await processIncident({
    eventType: "server_error",
    severity: "critical",
    accountId: "ops@aquagrid.io",
    page: "dashboard",
    action: "System health probe",
    message: "Upstream database returned HTTP 500",
    httpStatus: 500,
  }, makeEvent({}), env, fetchImpl, BASE_NOW + 200_000);
  assert.equal(result.emailSent, false);
  assert.equal(result.emailQueued, true);
  assert.equal(calls.length, 1);

  const successfulFetch = makeFetch();
  const retryResults = await flushDueRetries(env, successfulFetch.fetchImpl, BASE_NOW + 200_000 + 60_000);
  assert.deepEqual(retryResults, [true]);
  assert.equal(successfulFetch.calls.length, 1);
  assert.equal(successfulFetch.calls[0].url, "https://api.resend.com/emails");
});

test("incident handler enforces method, payload limits and never echoes secrets", async () => {
  const getResult = await incidentHandler(makeEvent({}, { httpMethod: "GET" }));
  assert.equal(getResult.statusCode, 405);

  const badResult = await incidentHandler(makeEvent("not-json"));
  assert.equal(badResult.statusCode, 400);

  const okResult = await incidentHandler(makeEvent({
    eventType: "frontend_error",
    severity: "high",
    accountId: "user@aquagrid.io",
    page: "logs",
    action: "page load",
    message: "Uncaught TypeError",
    password: "shouldNeverBeStored",
  }));
  assert.equal(okResult.statusCode, 202);
  const body = JSON.parse(okResult.body);
  assert.equal(body.ok, true);
  assert.equal(JSON.stringify(body).includes("shouldNeverBeStored"), false);
});

test("buildEmailContent includes all required fields", () => {
  const content = buildEmailContent({
    id: "agr-abcdef123456",
    severity: "high",
    category: "operational",
    timestamp: "2026-12-30T10:00:00.000Z",
    accountId: "admin@aquagrid.io",
    page: "dashboard",
    action: "Refresh water state",
    message: "Timeout",
    endpoint: "/api-proxy?endpoint=get-state",
    httpStatus: 504,
    attempts: 4,
    groupedCount: 4,
    firstSeenAt: "2026-12-30T10:00:00.000Z",
    lastSeenAt: "2026-12-30T10:05:00.000Z",
    device: { userAgent: "Chrome/120", platform: "Win32" },
    ipHash: "abc123",
    securitySignals: [],
    recentActivity: [],
  }, env);
  assert.equal(content.to, env.ALERT_EMAIL_TO);
  assert.match(content.text, /Number of attempts:\s+4/);
  assert.match(content.text, /HTTP status:\s+504/);
  assert.match(content.text, /Device \/ browser:\s+Chrome\/120/);
});

test("api-proxy preserves existing responses while monitoring backend failures", async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.RESEND_API_KEY;
  const originalRecipient = process.env.ALERT_EMAIL_TO;
  process.env.RESEND_API_KEY = env.RESEND_API_KEY;
  process.env.ALERT_EMAIL_TO = env.ALERT_EMAIL_TO;
  const sent = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith("https://api.resend.com")) {
      sent.push(JSON.parse(options.body));
      return { ok: true, status: 200, text: async () => "{}" };
    }
    if (String(url).includes("remote-state-change")) {
      return { ok: false, status: 503, text: async () => '{"detail":"service unavailable"}', headers: { get: () => "application/json" } };
    }
    return { ok: true, status: 200, text: async () => '{"flushing":{"water_level":10}}', headers: { get: () => "application/json" } };
  };
  try {
    const ok = await proxyHandler(makeEvent({}, { queryStringParameters: { endpoint: "get-state" } }));
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body, '{"flushing":{"water_level":10}}');

    const failed = await proxyHandler(makeEvent({ site_id: "MAJ101" }, {
      queryStringParameters: { endpoint: "remote-state-change" },
    }));
    assert.equal(failed.statusCode, 503);
    assert.equal(failed.body, '{"detail":"service unavailable"}');
    assert.ok(sent.some((email) => email.to.includes(env.ALERT_EMAIL_TO) && email.subject.startsWith("[CRITICAL]")));

    const badJson = await proxyHandler(makeEvent("not-json", {
      queryStringParameters: { endpoint: "remote-state-change" },
    }));
    assert.equal(badJson.statusCode, 400);

    const unknown = await proxyHandler(makeEvent({}, { queryStringParameters: { endpoint: "nonexistent" } }));
    assert.equal(unknown.statusCode, 404);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalKey;
    if (originalRecipient === undefined) delete process.env.ALERT_EMAIL_TO;
    else process.env.ALERT_EMAIL_TO = originalRecipient;
  }
});

test("alerts on the first wrong confirmation PIN for threshold and valve actions, then groups duplicates", async () => {
  const { fetchImpl, calls } = makeFetch();
  const pinFail = {
    eventType: "security_event",
    severity: "medium",
    category: "confirmation_pin_failure",
    accountId: "pin-user@aquagrid.io",
    page: "buildings/Building D1",
    action: "Confirm threshold changes (PIN)",
    message: "Incorrect PIN. Changes were not applied.",
    details: { buildingId: "D1" },
  };
  const event = makeEvent({}, { headers: { "x-nf-client-connection-ip": "198.51.100.21" } });
  const results = [];
  for (let i = 0; i < 4; i += 1) {
    results.push(await processIncident(pinFail, event, env, fetchImpl, BASE_NOW + 400_000 + i * 1_000));
  }
  assert.equal(results[0].emailSent, true);
  assert.equal(results[1].grouped, true);
  assert.equal(results[1].emailSent, false);
  assert.equal(results[2].emailSent, false);
  assert.equal(results[3].emailSent, false);
  assert.equal(calls.length, 1);
  const alert = JSON.parse(calls[0].options.body);
  assert.ok(alert.subject.startsWith("[HIGH]"));
  assert.match(alert.text, /Action performed: Confirm threshold changes \(PIN\)/);
  assert.match(alert.text, /Incorrect PIN\. Changes were not applied\./);
  assert.equal(alert.text.includes("1111"), false);

  const valvePin = await processIncident({
    ...pinFail,
    action: "Confirm valve control action (PIN)",
  }, event, env, fetchImpl, BASE_NOW + 405_000);
  assert.equal(valvePin.emailSent, true);
  assert.equal(calls.length, 2);
});

test("alerts on the first field-node offline / no changes applied threshold or valve error", async () => {
  const { fetchImpl, calls } = makeFetch();
  const offline = {
    eventType: "device_communication",
    severity: "high",
    accountId: "offline-user@aquagrid.io",
    page: "buildings/Building D1",
    action: "Update tank thresholds",
    message: "Field-node offline  No changes applied",
    endpoint: "/.netlify/functions/api-proxy?endpoint=remote-change-threshold",
  };
  const event = makeEvent({}, { headers: { "x-nf-client-connection-ip": "198.51.100.22" } });
  const results = [];
  for (let i = 0; i < 4; i += 1) {
    results.push(await processIncident(offline, event, env, fetchImpl, BASE_NOW + 500_000 + i * 1_000));
  }
  assert.equal(results[0].emailSent, true);
  assert.equal(results[1].grouped, true);
  assert.equal(results[1].emailSent, false);
  assert.equal(results[2].emailSent, false);
  assert.equal(results[3].emailSent, false);
  assert.equal(calls.length, 1);
  const alert = JSON.parse(calls[0].options.body);
  assert.ok(alert.subject.startsWith("[HIGH]"));
  assert.match(alert.text, /Field-node offline/);
  assert.match(alert.text, /Action performed: Update tank thresholds/);

  const valveOffline = await processIncident({
    ...offline,
    action: "Change valve state",
    endpoint: "/.netlify/functions/api-proxy?endpoint=remote-state-change",
  }, event, env, fetchImpl, BASE_NOW + 505_000);
  assert.equal(valveOffline.emailSent, true);
  assert.equal(calls.length, 2);
});

test("fresh CRITICAL device_communication incident sends email immediately (not suppressed by 3-strike)", async () => {
  const { fetchImpl, calls } = makeFetch();
  const criticalIncident = {
    eventType: "device_communication",
    severity: "critical",  // Explicit CRITICAL severity
    accountId: "critical-user@aquagrid.io",
    page: "buildings/Building D1",
    action: "Save threshold",
    message: "Critical device communication failure",
    endpoint: "/.netlify/functions/api-proxy?endpoint=remote-change-threshold",
    attempts: 1,
  };
  const event = makeEvent({}, { headers: { "x-nf-client-connection-ip": "198.51.100.30" } });
  const result = await processIncident(criticalIncident, event, env, fetchImpl, BASE_NOW + 600_000);
  assert.equal(result.grouped, false);
  assert.equal(result.emailSent, true);
  assert.equal(result.emailQueued, false);
  assert.equal(result.emailError, null);
  assert.equal(calls.length, 1);
  const alert = JSON.parse(calls[0].options.body);
  assert.ok(alert.subject.startsWith("[CRITICAL]"));
  assert.match(alert.text, /Critical device communication failure/);
});
