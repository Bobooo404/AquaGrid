/**
 * AquaGrid Error Reporting & Security Monitoring (server-side core).
 *
 * Design constraints:
 *  - No new runtime dependencies; uses Node built-ins available in Netlify Functions.
 *  - Never logs/stores passwords, auth tokens, cookies, API keys or request bodies.
 *  - Bounded in-memory incident/security state per warm function instance, plus
 *    sanitized structured JSON lines to Netlify Function logs (persistent log store).
 *  - Duplicate errors are grouped by fingerprint; critical/security events alert immediately.
 *  - Failed email deliveries are queued and retried with exponential backoff on later calls.
 */

import { createHash } from "node:crypto";

const MAX_STRING = 1_500;
const MAX_DETAILS_DEPTH = 4;
const MAX_DETAILS_KEYS = 30;
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const EMAIL_COOLDOWN_MS = 30 * 60 * 1000;
const CRITICAL_REMINDER_MS = 2 * 60 * 1000;
const MAX_STORED_INCIDENTS = 400;
const MAX_ACTIVITY_RECORDS = 400;
const MAX_PENDING_DELIVERIES = 60;
const MAX_EMAIL_ATTEMPTS = 5;
const MAX_EMAILS_PER_WINDOW = 12;
const EMAIL_WINDOW_MS = 10 * 60 * 1000;
const ESCALATION_ATTEMPTS = new Set([5, 10, 25, 50]);

const SEVERITIES = Object.freeze(["low", "medium", "high", "critical"]);
const SEVERITY_RANK = Object.freeze({ low: 0, medium: 1, high: 2, critical: 3 });
const EVENT_TYPES = Object.freeze([
  "frontend_error",
  "api_error",
  "network_error",
  "device_communication",
  "auth_failure",
  "auth_success",
  "security_event",
  "unusual_behavior",
  "server_error",
  "database_error",
]);

const SENSITIVE_KEY = /(pass(word|phrase)?|token|secret|api[-_]?key|auth(orization)?|cookie|session|credential|private[-_]?key|otp|pin|signature|sig|bearer)/i;
const SECRET_ENV_KEY = /(KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|HASH)/i;

const incidents = new Map();
const activityLog = [];
const pendingDeliveries = new Map();
const inFlightDeliveries = new Set();
const emailTimestamps = [];
const loginFailures = new Map();
const strikeFailures = new Map();
const knownDevices = new Map();
const apiRequests = new Map();
const unauthorizedEvents = new Map();
let missingProviderWarningLogged = false;

export function getAlertRecipient(env = process.env) {
  const recipient = typeof env?.ALERT_EMAIL_TO === "string" ? env.ALERT_EMAIL_TO.trim() : "";
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(recipient)) {
    throw new Error("ALERT_EMAIL_TO must be configured with a valid email address.");
  }
  return recipient;
}

function getConfiguredSecrets(env = process.env) {
  const secrets = [];
  for (const [key, value] of Object.entries(env || {})) {
    if (SECRET_ENV_KEY.test(key) && typeof value === "string" && value.length >= 4) {
      secrets.push(value);
    }
  }
  return secrets;
}

export function redactText(input, env = process.env) {
  if (input === null || input === undefined) return "";
  let out = String(input);
  for (const secret of getConfiguredSecrets(env)) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/((?:password|passwd|pwd|token|secret|api[-_]?key|authorization|cookie|session)\s*[:=]\s*)[^\s,;}&"'<>]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:token|api_key|apikey|key|secret|password|auth|sig|signature|code)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@");
  return out.slice(0, MAX_STRING);
}

export function sanitizeEndpoint(raw, env = process.env) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const text = redactText(raw.trim(), env);
  try {
    const isAbsolute = /^https?:\/\//i.test(text);
    const url = new URL(text, "https://aquagrid.local");
    const params = new URLSearchParams();
    for (const [key, value] of url.searchParams) {
      // Only the existing API selector query parameter is retained.
      if (key.toLowerCase() === "endpoint") params.set(key, value);
    }
    const qs = params.toString();
    const base = isAbsolute ? `${url.origin}${url.pathname}` : url.pathname;
    return redactText(`${base || "/"}${qs ? `?${qs}` : ""}`, env).slice(0, 300);
  } catch {
    return text.replace(/[?#].*$/, "").slice(0, 300);
  }
}

export function sanitizeDetails(value, env = process.env, depth = 0) {
  if (value === null || value === undefined) return null;
  if (depth > MAX_DETAILS_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") return redactText(value, env);
  if (typeof value === "number" || typeof value === "boolean") {
    return Number.isFinite(value) ? value : String(value).slice(0, 80);
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_DETAILS_KEYS).map((item) => sanitizeDetails(item, env, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value)) {
      if (count >= MAX_DETAILS_KEYS) {
        out.__truncated = true;
        break;
      }
      if (SENSITIVE_KEY.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeDetails(entry, env, depth + 1);
      }
      count += 1;
    }
    return out;
  }
  return redactText(String(value), env);
}

export function hashIdentifier(value) {
  return createHash("sha256").update(String(value ?? "unknown")).digest("hex").slice(0, 16);
}

function getClientIp(event) {
  const headers = event.headers || {};
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const nfIp = lower["x-nf-client-connection-ip"];
  if (nfIp) return String(nfIp).split(",")[0].trim();
  const forwarded = lower["x-forwarded-for"];
  if (forwarded) return String(forwarded).split(",")[0].trim();
  return event.requestContext?.identity?.sourceIp || "unknown";
}

function getDeviceInfo(event, clientDevice) {
  const headers = event.headers || {};
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const userAgent = lower["user-agent"]
    ? redactText(lower["user-agent"], process.env).slice(0, 240)
    : null;
  const sanitizedClient = sanitizeDetails(clientDevice, process.env, 0);
  const device = sanitizedClient && typeof sanitizedClient === "object" && !Array.isArray(sanitizedClient)
    ? { ...sanitizedClient }
    : {};
  if (userAgent && !device.userAgent) device.userAgent = userAgent;
  if (device.userAgent) device.userAgent = redactText(device.userAgent, process.env).slice(0, 240);
  return device;
}

function normalizeMessage(message) {
  return redactText(message, process.env)
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{16,}\b/g, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}t[\d:.z+-]+\b/g, "<timestamp>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function computeFingerprint(incident, accountKey) {
  const base = [
    incident.eventType,
    incident.category || "general",
    incident.page,
    incident.action,
    incident.endpoint || "",
    incident.httpStatus ?? "",
    normalizeMessage(incident.message),
    incident.securitySignal ? accountKey : "",
  ].join("|");
  return createHash("sha256").update(base).digest("hex").slice(0, 24);
}

function appendActivity(entry) {
  activityLog.unshift(entry);
  if (activityLog.length > MAX_ACTIVITY_RECORDS) activityLog.length = MAX_ACTIVITY_RECORDS;
  // Netlify Function logs are server-side, sanitized and retained by the platform.
  console.info("[AquaGridIncident]", JSON.stringify(entry));
}

function bumpSeverity(current, minimum) {
  return SEVERITY_RANK[minimum] > SEVERITY_RANK[current] ? minimum : current;
}

function recordStrike(key, now) {
  const entries = (strikeFailures.get(key) || []).filter((ts) => now - ts <= DEDUPE_WINDOW_MS);
  entries.push(now);
  strikeFailures.set(key, entries);
  if (strikeFailures.size > 1000) {
    const oldest = strikeFailures.keys().next().value;
    strikeFailures.delete(oldest);
  }
  return entries.length;
}

function isThresholdOrValveAction(incident) {
  return incident.category === "confirmation_pin_failure" ||
    /threshold|valve/i.test(String(incident.action || ""));
}

function classifyThreeStrike(incident) {
  if (incident.eventType === "auth_failure") return "login";
  // Threshold and valve errors alert on the very first occurrence instead of waiting for 3 strikes.
  if (isThresholdOrValveAction(incident)) return null;
  if (incident.eventType === "device_communication" || incident.category === "device_communication" ||
      incident.category === "repeated_device_failures") {
    return "device_control";
  }
  return null;
}

function applySecurityRules(incident, accountKey, ipHash, now) {
  const signals = [];
  let severity = incident.severity;
  const strikeGroup = classifyThreeStrike(incident);
  let strikeCount = 0;

  if (incident.eventType === "auth_failure") {
    const byAccount = loginFailures.get(accountKey) || [];
    const byIp = loginFailures.get(`ip:${ipHash}`) || [];
    byAccount.push(now);
    byIp.push(now);
    loginFailures.set(accountKey, byAccount.filter((ts) => now - ts <= 10 * 60 * 1000));
    loginFailures.set(`ip:${ipHash}`, byIp.filter((ts) => now - ts <= 10 * 60 * 1000));
    const accountCount = loginFailures.get(accountKey).length;
    const ipCount = loginFailures.get(`ip:${ipHash}`).length;
    // 3-strike login rule: alert immediately on the 3rd failure for an account or source.
    // Failures 1 and 2 are recorded silently to avoid email spam.
    strikeCount = Math.max(accountCount, ipCount);
    if (strikeCount >= 3) {
      severity = bumpSeverity(severity, "critical");
      signals.push(`Repeated login failures (account: ${accountCount}, source: ${ipCount} in 10 min)`);
      incident.category = "repeated_login_failures";
      incident.immediate = true;
      incident.attempts = Math.max(incident.attempts, strikeCount);
    }
  }

  if (incident.eventType === "auth_success") {
    const previous = knownDevices.get(accountKey);
    const uaHash = hashIdentifier(incident.device?.userAgent || "unknown");
    const recentFailures = (loginFailures.get(accountKey) || []).length;
    if (previous && now - previous.seenAt <= 24 * 60 * 60 * 1000 &&
        (previous.ipHash !== ipHash || previous.uaHash !== uaHash)) {
      severity = bumpSeverity(severity, "critical");
      signals.push("Suspicious sign-in: new source IP or browser/device for this account");
      incident.category = "suspicious_sign_in";
      incident.immediate = true;
    }
    if (recentFailures >= 3) {
      severity = bumpSeverity(severity, "critical");
      signals.push(`Sign-in succeeded after ${recentFailures} recent failed attempts`);
      incident.category = "suspicious_sign_in";
      incident.immediate = true;
    }
    loginFailures.delete(accountKey);
    knownDevices.set(accountKey, { ipHash, uaHash, seenAt: now });
    if (knownDevices.size > 500) {
      const oldest = knownDevices.keys().next().value;
      knownDevices.delete(oldest);
    }
  }

  if (incident.httpStatus === 401 || incident.httpStatus === 403 ||
      incident.category === "unauthorized_access") {
    const events = unauthorizedEvents.get(ipHash) || [];
    events.push(now);
    unauthorizedEvents.set(ipHash, events.filter((ts) => now - ts <= 10 * 60 * 1000));
    const count = unauthorizedEvents.get(ipHash).length;
    if (count >= 8) {
      severity = bumpSeverity(severity, "critical");
      signals.push(`Repeated unauthorized access attempts (${count} in 10 min)`);
      incident.category = "unauthorized_access";
      incident.immediate = true;
    } else if (count >= 3) {
      severity = bumpSeverity(severity, "high");
      signals.push(`Unauthorized access pattern (${count} events in 10 min)`);
      incident.category = "unauthorized_access";
    }
  }

  if (incident.category === "excessive_api_requests") {
    severity = bumpSeverity(severity, incident.immediate ? "critical" : "high");
    signals.push("Excessive API request volume from a single source");
  }

  if (incident.eventType === "security_event" || incident.eventType === "unusual_behavior") {
    severity = bumpSeverity(severity, incident.immediate ? "critical" : "high");
  }

  if (incident.eventType === "database_error" || (incident.httpStatus >= 500 && incident.httpStatus <= 599)) {
    severity = bumpSeverity(severity, "critical");
    incident.immediate = true;
  }

  if (incident.category === "device_communication" && incident.attempts >= 3) {
    severity = bumpSeverity(severity, "critical");
    signals.push("Repeated field-device communication failure");
    incident.immediate = true;
  }

  // Non-threshold/valve device failures follow the same 3-strike rule.
  if (!incident.immediate && strikeGroup === "device_control") {
    const key = [strikeGroup, hashIdentifier(accountKey), ipHash, incident.action, normalizeMessage(incident.message)].join("|");
    strikeCount = recordStrike(key, now);
    if (strikeCount >= 3) {
      severity = bumpSeverity(severity, "critical");
      signals.push(`Repeated field-device communication failures (${strikeCount} in 10 min)`);
      incident.category = "repeated_device_failures";
      incident.immediate = true;
      incident.attempts = Math.max(incident.attempts, strikeCount);
    }
  }

  incident.severity = severity;
  incident.securitySignals = signals;
  return { strikeGroup, strikeCount };
}

function canSendEmailNow(now) {
  while (emailTimestamps.length && now - emailTimestamps[0] > EMAIL_WINDOW_MS) {
    emailTimestamps.shift();
  }
  return emailTimestamps.length < MAX_EMAILS_PER_WINDOW;
}

function noteEmailSent(now) {
  emailTimestamps.push(now);
}

export function buildEmailContent(incident, env = process.env) {
  const device = incident.device || {};
  const deviceSummary = [
    device.userAgent,
    device.platform,
    device.language,
    device.screen,
    typeof device.online === "boolean" ? `online=${device.online}` : null,
  ].filter(Boolean).join(" | ") || "Not available";

  const lines = [
    "AquaGrid Automated Incident Report",
    "==================================",
    `Incident ID:      ${incident.id}`,
    `Severity:         ${incident.severity.toUpperCase()}`,
    `Category:         ${incident.category}`,
    `Event type:       ${incident.eventType}`,
    `Timestamp:        ${incident.timestamp}`,
    `Account ID:       ${incident.accountId || "unauthenticated / unknown"}`,
    `Affected page:    ${incident.page}`,
    `Action performed: ${incident.action}`,
    `Error message:    ${incident.message}`,
    `API endpoint:     ${incident.endpoint || "n/a"}`,
    `HTTP status:      ${incident.httpStatus ?? "n/a"}`,
    `Number of attempts: ${incident.attempts} (grouped duplicates: ${incident.groupedCount})`,
    `First seen:       ${incident.firstSeenAt}`,
    `Last seen:        ${incident.lastSeenAt}`,
    `Device / browser: ${deviceSummary}`,
    `Source hash:      ${incident.ipHash}`,
    "",
  ];

  if (incident.securitySignals.length > 0) {
    lines.push("Security signals:", ...incident.securitySignals.map((s) => `  - ${s}`), "");
  }
  if (incident.details && Object.keys(incident.details).length > 0) {
    lines.push("Sanitized context:", JSON.stringify(incident.details, null, 2), "");
  }
  lines.push(
    `Recent related activity (${incident.recentActivity.length}):`,
    ...incident.recentActivity.map((a) => `  - ${a.timestamp} [${a.severity}] ${a.action}: ${a.message}`),
    "",
    "Passwords, authentication tokens, cookies and API secrets are never included in this report.",
  );

  const subjectTag = incident.severity === "critical" ? "[CRITICAL]" : `[${incident.severity.toUpperCase()}]`;
  return {
    incidentId: incident.id,
    severity: incident.severity,
    category: incident.category,
    to: getAlertRecipient(env),
    from: env?.ALERT_EMAIL_FROM || "AquaGrid Monitoring <onboarding@resend.dev>",
    subject: `${subjectTag} AquaGrid ${incident.category} · ${incident.page} · ${incident.id}`,
    text: lines.join("\n").slice(0, 25_000),
  };
}

function providerConfig(env = process.env) {
  // Diagnostic: log which provider keys are present (never log values)
  const availableKeys = Object.keys(env || {}).filter((k) =>
    /^(RESEND_API_KEY|SENDGRID_API_KEY|MAILGUN_API_KEY|MAILGUN_DOMAIN|EMAILJS_SERVICE_ID|EMAILJS_TEMPLATE_ID|EMAILJS_PUBLIC_KEY|EMAILJS_PRIVATE_KEY|EMAILJS_ACCESS_TOKEN)$/i.test(k)
  );
  if (availableKeys.length > 0) {
    console.info("[AquaGridIncident] Provider env vars present:", availableKeys.join(", "));
  } else {
    console.warn("[AquaGridIncident] No email provider env vars detected in process.env");
  }

  if (env.RESEND_API_KEY) return { provider: "resend", apiKey: env.RESEND_API_KEY };
  if (env.SENDGRID_API_KEY) return { provider: "sendgrid", apiKey: env.SENDGRID_API_KEY };
  if (env.MAILGUN_API_KEY && env.MAILGUN_DOMAIN) {
    return { provider: "mailgun", apiKey: env.MAILGUN_API_KEY, domain: env.MAILGUN_DOMAIN };
  }
  if (env.EMAILJS_SERVICE_ID && env.EMAILJS_TEMPLATE_ID && env.EMAILJS_PUBLIC_KEY) {
    return {
      provider: "emailjs",
      serviceId: env.EMAILJS_SERVICE_ID,
      templateId: env.EMAILJS_TEMPLATE_ID,
      publicKey: env.EMAILJS_PUBLIC_KEY,
      privateKey: env.EMAILJS_PRIVATE_KEY || env.EMAILJS_ACCESS_TOKEN || "",
    };
  }
  return null;
}

export async function sendAlertEmail(content, env = process.env, fetchImpl = globalThis.fetch) {
  const config = providerConfig(env);
  if (!config) {
    if (!missingProviderWarningLogged) {
      missingProviderWarningLogged = true;
      console.warn("[AquaGridIncident] Alert email queued: configure RESEND_API_KEY, SENDGRID_API_KEY, MAILGUN_API_KEY+MAILGUN_DOMAIN, or EMAILJS_SERVICE_ID+EMAILJS_TEMPLATE_ID+EMAILJS_PUBLIC_KEY (+EMAILJS_PRIVATE_KEY) on the Netlify site to enable delivery.");
    }
    return { ok: false, error: "No email provider configured", notConfigured: true, emailSent: false, emailQueued: false };
  }

  let url;
  let options;
  if (config.provider === "resend") {
    url = "https://api.resend.com/emails";
    options = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: content.from,
        to: [content.to],
        subject: content.subject,
        text: content.text,
      }),
    };
  } else if (config.provider === "sendgrid") {
    url = "https://api.sendgrid.com/v3/mail/send";
    options = {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: content.to }] }],
        from: { email: extractEmailAddress(content.from) },
        subject: content.subject,
        content: [{ type: "text/plain", value: content.text }],
      }),
    };
  } else if (config.provider === "emailjs") {
    url = "https://api.emailjs.com/api/v1.0/email/send";
    const payload = {
      service_id: config.serviceId,
      template_id: config.templateId,
      user_id: config.publicKey,
      accessToken: config.privateKey || undefined,
      template_params: {
        to_email: content.to,
        to_name: "AquaGrid Monitoring",
        from_name: content.from,
        subject: content.subject,
        message: content.text,
      },
    };
    options = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    };
  } else {
    url = `https://api.mailgun.net/v3/${encodeURIComponent(config.domain)}/messages`;
    const form = new URLSearchParams();
    form.set("from", content.from);
    form.set("to", content.to);
    form.set("subject", content.subject);
    form.set("text", content.text);
    options = {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`api:${config.apiKey}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    };
  }

  try {
    const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      const sanitizedDetail = redactText(detail, env).slice(0, 160);
      const errorMsg = `${config.provider} HTTP ${response.status}${detail ? `: ${sanitizedDetail}` : ""}`;
      
      // Special handling for Resend unverified sender error
      let resendUnverified = false;
      if (config.provider === "resend" && response.status === 403 && detail.includes("verified")) {
        resendUnverified = true;
        console.error("[AquaGridIncident] Resend sender not verified. Use a verified domain/sender in ALERT_EMAIL_FROM, or test with your Resend account email as ALERT_EMAIL_TO.");
      }
      
      return {
        ok: false,
        error: errorMsg,
        resendUnverified,
        httpStatus: response.status,
      };
    }
    return { ok: true, provider: config.provider };
  } catch (error) {
    return { ok: false, error: `${config.provider} delivery failed: ${redactText(error?.message || "network error", env)}` };
  }
}

function extractEmailAddress(value) {
  const match = String(value || "").match(/<([^<>@]+@[^<>]+)>/);
  return match ? match[1] : String(value || "").trim();
}

async function attemptDelivery(emailContent, env, fetchImpl, deliveryId, now = Date.now()) {
  if (inFlightDeliveries.has(deliveryId)) return false;
  inFlightDeliveries.add(deliveryId);
  try {
    const result = await sendAlertEmail(emailContent, env, fetchImpl);
    if (result.ok) {
      pendingDeliveries.delete(deliveryId);
      noteEmailSent(now);
      appendActivity({
        kind: "email_sent",
        timestamp: new Date().toISOString(),
        incidentId: emailContent.incidentId,
        severity: emailContent.severity,
        category: emailContent.category,
        recipient: "configured production address",
        provider: result.provider,
        deliveryId,
      });
      return true;
    }

    const pending = pendingDeliveries.get(deliveryId);
    if (pending) {
      pending.attempts += 1;
      if (pending.attempts >= MAX_EMAIL_ATTEMPTS) {
        pendingDeliveries.delete(deliveryId);
        console.error("[AquaGridIncident] Email delivery abandoned after retries:",
          JSON.stringify({ deliveryId, incidentId: emailContent.incidentId, reason: redactText(result.error, env) }));
      } else {
        const delayMs = Math.min(60_000 * 2 ** (pending.attempts - 1), 60 * 60 * 1000);
        pending.nextAttemptAt = now + delayMs;
      }
    }
    appendActivity({
      kind: "email_retry_scheduled",
      timestamp: new Date().toISOString(),
      incidentId: emailContent.incidentId,
      severity: emailContent.severity,
      category: emailContent.category,
      reason: redactText(result.error, env),
      deliveryId,
    });
    return false;
  } finally {
    inFlightDeliveries.delete(deliveryId);
  }
}

export async function flushDueRetries(env = process.env, fetchImpl = globalThis.fetch, now = Date.now()) {
  const due = [...pendingDeliveries.values()]
    .filter((item) => item.nextAttemptAt <= now && !inFlightDeliveries.has(item.deliveryId))
    .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)
    .slice(0, 3);
  const results = [];
  for (const item of due) {
    results.push(await attemptDelivery(item.content, env, fetchImpl, item.deliveryId, now));
  }
  return results;
}

/**
 * Validates, sanitizes, groups and evaluates a single incident event.
 * Returns { incident, emailSent, grouped } for the HTTP handler (never leaks secrets).
 */
export async function processIncident(input, event = {}, env = process.env, fetchImpl = globalThis.fetch, now = Date.now()) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, statusCode: 400, error: "Incident payload must be a JSON object." };
  }

  const rawType = typeof input.eventType === "string" ? input.eventType.trim().toLowerCase() : "frontend_error";
  const eventType = EVENT_TYPES.includes(rawType) ? rawType : "frontend_error";
  const rawSeverity = typeof input.severity === "string" ? input.severity.trim().toLowerCase() : "medium";
  const severity = SEVERITIES.includes(rawSeverity) ? rawSeverity : "medium";
  const accountId = redactText(input.accountId || "unauthenticated", env).slice(0, 120);
  const page = redactText(input.page || "unknown", env).slice(0, 160);
  const action = redactText(input.action || "unspecified", env).slice(0, 200);
  const message = redactText(input.message || "Unspecified error", env).slice(0, MAX_STRING);
  const endpoint = sanitizeEndpoint(input.endpoint, env);
  const statusNum = Number(input.httpStatus);
  const httpStatus = Number.isInteger(statusNum) && statusNum >= 100 && statusNum <= 599 ? statusNum : null;
  const requestedAttempts = Number(input.attempts);
  const attempts = Number.isInteger(requestedAttempts) && requestedAttempts > 0
    ? Math.min(requestedAttempts, 10_000)
    : 1;
  const timestamp = typeof input.timestamp === "string" && !Number.isNaN(Date.parse(input.timestamp))
    ? new Date(input.timestamp).toISOString()
    : new Date(now).toISOString();

  const ipHash = hashIdentifier(getClientIp(event));
  const device = getDeviceInfo(event, input.device);
  const details = sanitizeDetails(input.details, env) || {};

  const category = typeof input.category === "string" && /^[a-z0-9_-]{1,40}$/i.test(input.category)
    ? input.category.toLowerCase()
    : eventType === "device_communication"
      ? "device_communication"
      : eventType.startsWith("auth_") || eventType === "security_event"
        ? "security"
        : "operational";

  const incident = {
    eventType,
    severity,
    category,
    accountId,
    page,
    action,
    message,
    endpoint,
    httpStatus,
    attempts,
    timestamp,
    device,
    details,
    ipHash,
    securitySignals: [],
    immediate: input.immediate === true,
  };
  const { strikeGroup, strikeCount } = applySecurityRules(incident, accountId, ipHash, now);
  // Explicit CRITICAL severity (from input or security rules) always alerts immediately.
  if (incident.severity === "critical") incident.immediate = true;
  // 3-strike rule: first two strike events are logged silently; the 3rd alerts immediately.
  // Already-critical immediate events (e.g. 5xx) still alert on the first occurrence.
  const silentThreeStrike = Boolean(strikeGroup && strikeCount < 3 && !incident.immediate);
  // Only events that actually belong to the 3-strike sequence are tracked as strike groups;
  // immediate critical events (e.g. 5xx) keep normal duplicate grouping/attempt counts.
  const isRepeatedStrikeCategory = incident.category === "repeated_login_failures" ||
    incident.category === "repeated_pin_failures" ||
    incident.category === "repeated_device_failures";
  const trackedStrikeGroup = strikeGroup && (silentThreeStrike || isRepeatedStrikeCategory)
    ? strikeGroup
    : null;

  const fingerprint = computeFingerprint(incident, accountId);
  const existing = incidents.get(fingerprint);
  let grouped = false;
  let record;
  let shouldEmail = false;

  if (existing && now - new Date(existing.firstSeenAt).getTime() <= DEDUPE_WINDOW_MS) {
    grouped = true;
    const wasCritical = existing.severity === "critical";
    const isStrikeGroup = Boolean(existing.strikeGroup);
    existing.attempts = isStrikeGroup
      ? Math.max(existing.attempts, incident.attempts)
      : existing.attempts + attempts;
    existing.lastSeenAt = new Date(now).toISOString();
    existing.severity = bumpSeverity(existing.severity, incident.severity);
    if (incident.securitySignals.length) {
      existing.securitySignals = [...new Set([...existing.securitySignals, ...incident.securitySignals])].slice(0, 10);
    }
    existing.recentActivity.push({
      timestamp: incident.timestamp,
      severity: incident.severity,
      action: incident.action,
      message: incident.message,
    });
    if (existing.recentActivity.length > 8) existing.recentActivity.shift();
    record = existing;
    const sinceLastEmail = now - new Date(existing.lastEmailedAt || existing.firstSeenAt).getTime();
    const escalated = ESCALATION_ATTEMPTS.has(existing.attempts);
    const newCriticalAlert = !wasCritical && existing.severity === "critical";
    const criticalReminder = existing.severity === "critical" && incident.immediate &&
      sinceLastEmail >= (isStrikeGroup ? EMAIL_COOLDOWN_MS : CRITICAL_REMINDER_MS);
    shouldEmail = (newCriticalAlert || criticalReminder || (escalated && sinceLastEmail >= EMAIL_COOLDOWN_MS))
      && !silentThreeStrike;
  } else {
    const id = `agr-${fingerprint.slice(0, 12)}`;
    const accountHash = hashIdentifier(incident.accountId);
    const priorStrikeActivity = trackedStrikeGroup
      ? activityLog
          .filter((a) => a.kind === "incident" && a.strikeGroup === trackedStrikeGroup &&
            a.accountHash === accountHash &&
            (strikeGroup === "login" || a.ipHash === ipHash) &&
            now - Date.parse(a.timestamp) <= DEDUPE_WINDOW_MS)
          .map((a) => ({ timestamp: a.timestamp, severity: a.severity, action: a.action, message: a.message }))
          .reverse()
          .slice(-7)
      : [];
    record = {
      ...incident,
      id,
      firstSeenAt: priorStrikeActivity[0]?.timestamp || incident.timestamp,
      lastSeenAt: incident.timestamp,
      groupedCount: trackedStrikeGroup ? incident.attempts : 1,
      strikeGroup: trackedStrikeGroup,
      lastEmailedAt: null,
      recentActivity: [
        ...priorStrikeActivity,
        { timestamp: incident.timestamp, severity: incident.severity, action: incident.action, message: incident.message },
      ],
    };
    incidents.set(fingerprint, record);
    if (incidents.size > MAX_STORED_INCIDENTS) {
      const oldest = incidents.keys().next().value;
      incidents.delete(oldest);
    }
    shouldEmail = !silentThreeStrike;
  }

  appendActivity({
    kind: "incident",
    id: record.id,
    timestamp: incident.timestamp,
    severity: record.severity,
    category: record.category,
    eventType: record.eventType,
    accountHash: hashIdentifier(record.accountId),
    page: record.page,
    action: record.action,
    message: record.message,
    endpoint: record.endpoint,
    httpStatus: record.httpStatus,
    attempts: record.attempts,
    ipHash,
    device: record.device,
    strikeGroup: record.strikeGroup || null,
    securitySignals: record.securitySignals,
  });

  let emailSent = false;
  let emailQueued = false;
  let emailDeferred = false;
  let emailError = null;

  if (shouldEmail) {
    if (canSendEmailNow(now)) {
      const content = buildEmailContent(record, env);
      const deliveryId = `${record.id}-${now}`;
      if (pendingDeliveries.size >= MAX_PENDING_DELIVERIES) {
        const oldest = pendingDeliveries.keys().next().value;
        pendingDeliveries.delete(oldest);
      }
      pendingDeliveries.set(deliveryId, {
        deliveryId,
        content,
        attempts: 0,
        nextAttemptAt: now,
      });
      const deliveryResult = await attemptDelivery(content, env, fetchImpl, deliveryId, now);
      emailSent = deliveryResult;
      emailQueued = !deliveryResult;
      if (!deliveryResult) {
        const pending = pendingDeliveries.get(deliveryId);
        if (pending) {
          emailError = pending.attempts > 0 ? "retry_scheduled" : "provider_error";
        }
      }
      if (emailSent) record.lastEmailedAt = new Date(now).toISOString();
    } else {
      emailDeferred = true;
      emailError = "rate_limited";
      console.warn("[AquaGridIncident] Email alert rate cap reached; activity logged and grouped:",
        JSON.stringify({ id: record.id, severity: record.severity, attempts: record.attempts }));
    }
  }

  return {
    ok: true,
    incidentId: record.id,
    severity: record.severity,
    category: record.category,
    grouped,
    attempts: record.attempts,
    emailSent,
    emailQueued,
    emailDeferred,
    emailError,
  };
}

/**
 * Passive server-side monitor for the existing api-proxy function.
 * Never alters proxy responses; only emits sanitized incident records.
 */
export function monitorProxyRequest(event, env = process.env, fetchImpl = globalThis.fetch) {
  const ipHash = hashIdentifier(getClientIp(event));
  const headers = event.headers || {};
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const device = { userAgent: redactText(lower["user-agent"] || "", env).slice(0, 240) };
  const endpointParam = event.queryStringParameters?.endpoint || "get-state";
  const endpoint = `/.netlify/functions/api-proxy?endpoint=${encodeURIComponent(String(endpointParam).slice(0, 60))}`;
  const now = Date.now();

  const requests = apiRequests.get(ipHash) || [];
  requests.push(now);
  const windowRequests = requests.filter((ts) => now - ts <= 60_000);
  apiRequests.set(ipHash, windowRequests);
  if (apiRequests.size > 500) {
    const oldest = apiRequests.keys().next().value;
    apiRequests.delete(oldest);
  }
  if (windowRequests.length === 61 || windowRequests.length === 120) {
    void processIncident({
      eventType: "security_event",
      category: "excessive_api_requests",
      severity: windowRequests.length >= 120 ? "critical" : "high",
      immediate: windowRequests.length >= 120,
      accountId: "unauthenticated",
      page: "api-proxy",
      action: "API request volume check",
      message: `${windowRequests.length} API requests within 60 seconds from one source`,
      endpoint,
      attempts: windowRequests.length,
      device,
    }, event, env, fetchImpl, now);
  }

  const emit = (partial) => {
    void processIncident({
      accountId: "unauthenticated",
      page: "api-proxy",
      action: "Backend API request",
      endpoint,
      timestamp: new Date().toISOString(),
      device,
      ...partial,
    }, event, env, fetchImpl, Date.now()).catch((error) => {
      console.error("[AquaGridIncident] Monitor failed:", redactText(error?.message, env));
    });
  };

  return { emit, ipHash };
}
