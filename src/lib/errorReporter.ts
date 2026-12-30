/**
 * Passive client-side error & security signal collector.
 *
 * Sends only sanitized metadata to the server-side Netlify Function
 * (/.netlify/functions/incident-report), which performs alerting and email
 * delivery. Never reads or transmits cookies, localStorage credentials,
 * input values, Authorization headers, or request/response bodies.
 * All reporting is fire-and-forget and can never affect app behaviour or UI.
 */

export type IncidentSeverity = "low" | "medium" | "high" | "critical";
export type IncidentType =
  | "frontend_error"
  | "api_error"
  | "network_error"
  | "device_communication"
  | "auth_failure"
  | "auth_success"
  | "security_event"
  | "unusual_behavior";

export interface IncidentInput {
  eventType?: IncidentType;
  severity?: IncidentSeverity;
  accountId?: string | null;
  page?: string;
  action?: string;
  message: string;
  endpoint?: string | null;
  httpStatus?: number | null;
  attempts?: number;
  category?: string;
  details?: Record<string, unknown>;
  immediate?: boolean;
  /** Bypass the short client-side throttle so the server can count 3-strike attempts accurately. */
  strikeTracked?: boolean;
}

interface ReportContext {
  accountId: string | null;
  page: string;
  action: string;
}

const REPORT_ENDPOINT = "/.netlify/functions/incident-report";
const SENSITIVE_KEY = /(pass(word|phrase)?|token|secret|api[-_]?key|auth(orization)?|cookie|session|credential|otp|pin|signature|sig)/i;
const CLIENT_DEDUPE_MS = 30_000;
const MAX_MESSAGE_LENGTH = 1_000;

let initialized = false;
let context: ReportContext = { accountId: null, page: "unknown", action: "unspecified" };
const recentReports = new Map<string, number>();

function sanitizeText(value: unknown, maxLength = MAX_MESSAGE_LENGTH): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/([?&](?:token|api_key|apikey|key|secret|password|auth|sig|signature|code)=)[^&#\s]+/gi, "$1[REDACTED]")
    .slice(0, maxLength);
}

function sanitizeEndpoint(raw: string): string {
  try {
    const isAbsolute = /^https?:\/\//i.test(raw);
    const url = new URL(raw, window.location.origin);
    const params = new URLSearchParams();
    for (const [key, value] of url.searchParams) {
      if (key.toLowerCase() === "endpoint") params.set(key, sanitizeText(value, 60));
    }
    const query = params.toString();
    const base = isAbsolute ? `${url.origin}${url.pathname}` : url.pathname;
    return `${base || "/"}${query ? `?${query}` : ""}`.slice(0, 300);
  } catch {
    return sanitizeText(raw.split(/[?#]/)[0], 300);
  }
}

function sanitizeDetails(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 3) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (count >= 20) break;
    if (SENSITIVE_KEY.test(key)) {
      out[key] = "[REDACTED]";
    } else if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") {
      out[key] = typeof entry === "string" ? sanitizeText(entry, 300) : entry;
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      out[key] = sanitizeDetails(entry, depth + 1) ?? "[NESTED]";
    }
    count += 1;
  }
  return out;
}

function getDeviceInfo(): Record<string, unknown> {
  try {
    return {
      userAgent: sanitizeText(navigator.userAgent, 240),
      platform: sanitizeText(navigator.platform, 80),
      language: sanitizeText(navigator.language, 40),
      screen: `${screen.width}x${screen.height}`,
      online: navigator.onLine,
    };
  } catch {
    return {};
  }
}

function shouldThrottleClient(incident: IncidentInput, page: string): boolean {
  if (incident.strikeTracked) return false;
  const key = [
    incident.eventType || "frontend_error",
    sanitizeText(incident.message, 160).toLowerCase(),
    incident.endpoint || "",
    incident.httpStatus ?? "",
    page,
  ].join("|");
  const now = Date.now();
  for (const [existingKey, at] of recentReports) {
    if (now - at > CLIENT_DEDUPE_MS) recentReports.delete(existingKey);
  }
  if (recentReports.has(key)) return true;
  recentReports.set(key, now);
  return false;
}

function postReport(payload: Record<string, unknown>, retriesLeft = 1): void {
  try {
    void fetch(REPORT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      credentials: "omit",
      keepalive: true,
    }).catch(() => {
      if (retriesLeft > 0) {
        window.setTimeout(() => postReport(payload, retriesLeft - 1), 1_500);
      }
    });
  } catch {
    // Reporting must never disturb the application.
  }
}

export function setErrorReportingContext(next: Partial<ReportContext>): void {
  context = { ...context, ...next };
}

export function reportIncident(input: IncidentInput, attempts = 1): void {
  try {
    const page = sanitizeText(input.page || context.page, 160) || "unknown";
    if (shouldThrottleClient(input, page)) return;

    const payload: Record<string, unknown> = {
      eventType: input.eventType || "frontend_error",
      severity: input.severity || "medium",
      accountId: sanitizeText(input.accountId ?? context.accountId ?? "unauthenticated", 120),
      timestamp: new Date().toISOString(),
      page,
      action: sanitizeText(input.action || context.action, 200),
      message: sanitizeText(input.message || "Unspecified error") || "Unspecified error",
      attempts: Math.max(1, Math.min(10_000, Math.floor(attempts))),
      device: getDeviceInfo(),
      details: sanitizeDetails(input.details),
    };
    if (input.endpoint) payload.endpoint = sanitizeEndpoint(input.endpoint);
    if (typeof input.httpStatus === "number") payload.httpStatus = input.httpStatus;
    if (input.category) payload.category = sanitizeText(input.category, 40);
    if (input.immediate) payload.immediate = true;

    postReport(payload);
  } catch {
    // Never throw from the reporting layer.
  }
}

export function reportAuthEvent(
  outcome: "auth_failure" | "auth_success",
  accountId: string,
  extra?: { message?: string; details?: Record<string, unknown> },
): void {
  setErrorReportingContext({ accountId: sanitizeText(accountId, 120) || null, page: "login", action: "sign-in" });
  reportIncident({
    eventType: outcome,
    severity: outcome === "auth_failure" ? "medium" : "low",
    category: outcome === "auth_failure" ? "login_failure" : "sign_in",
    page: "login",
    action: "sign-in",
    message: extra?.message || (outcome === "auth_failure"
      ? "Sign-in attempt failed (invalid email or password)"
      : "Successful sign-in"),
    details: extra?.details,
    strikeTracked: outcome === "auth_failure",
  });
}

export function reportActionError(input: IncidentInput): void {
  reportIncident({
    eventType: "device_communication",
    severity: "high",
    strikeTracked: true,
    ...input,
    action: input.action || context.action,
  });
}

function describeFetchUrl(input: RequestInfo | URL): string {
  try {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.toString();
    return input.url || "";
  } catch {
    return "";
  }
}

/**
 * Installs global crash, rejection and failed-request listeners exactly once.
 * Wraps window.fetch transparently: return value, body and errors are untouched.
 */
export function initErrorReporting(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  window.addEventListener("error", (event) => {
    reportIncident({
      eventType: "frontend_error",
      severity: "high",
      message: event.message || "Uncaught frontend error",
      action: "page execution",
      details: event.filename
        ? { source: sanitizeText(event.filename, 200), line: event.lineno, column: event.colno }
        : undefined,
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    reportIncident({
      eventType: "frontend_error",
      severity: "high",
      message: reason instanceof Error
        ? reason.message
        : sanitizeText(typeof reason === "string" ? reason : "Unhandled promise rejection"),
      action: "async operation",
    });
  });

  const originalFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = describeFetchUrl(input);
    let endpoint: string | null = null;
    try {
      if (rawUrl && !rawUrl.includes("incident-report")) {
        endpoint = sanitizeEndpoint(rawUrl);
      }
    } catch {
      endpoint = null;
    }
    const method = (init?.method || (typeof input === "object" && !(input instanceof URL) ? input.method : "GET")).toUpperCase();
    const action = `${method} ${endpoint ? endpoint.split("?")[0].split("/").pop() || "request" : "request"}`;

    const result = originalFetch(input, init);
    result.then(
      (response) => {
        if (!endpoint || response.ok) return;
        const status = response.status;
        const severity: IncidentSeverity = status >= 500
          ? "critical"
          : status === 401 || status === 403 || status === 429
            ? "high"
            : "medium";
        reportIncident({
          eventType: status === 401 || status === 403 ? "security_event" : "api_error",
          severity,
          category: status >= 500 || status === 504 ? "device_communication" : "http_failure",
          message: `HTTP ${status} returned by ${endpoint}`,
          endpoint,
          httpStatus: status,
          action,
          immediate: status >= 500,
        });
      },
      (error: unknown) => {
        if (!endpoint) return;
        reportIncident({
          eventType: "network_error",
          severity: "high",
          category: "device_communication",
          message: error instanceof Error ? error.message : "Network request failed",
          endpoint,
          action,
        });
      },
    );
    return result;
  }) as typeof window.fetch;
}
