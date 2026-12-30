import { flushDueRetries, monitorProxyRequest } from "./_lib/incident-core.mjs";

const HISTORY_ENDPOINT_URL = process.env.API_GET_HISTORY_URL?.trim() || "";
const timeoutSetting = Number(process.env.API_TIMEOUT_MS);
const API_TIMEOUT_MS = Number.isFinite(timeoutSetting) && timeoutSetting >= 500 && timeoutSetting <= 60000
  ? Math.floor(timeoutSetting)
  : 15000;

const ENDPOINTS = {
  "get-state": {
    url: "https://server.manurobotics.com/auto_logs_2/api/get-state",
    body: JSON.stringify({ site_id: "MAJ101", building_id: "D", wing_id: "1" }),
  },
  "remote-change-threshold": {
    url: "https://server.manurobotics.com/auto_logs_2_remote/api/remote-change-threshold",
  },
  "remote-state-change": {
    url: "https://server.manurobotics.com/auto_logs_2_remote/api/remote-state-change",
  },
  "get-history": HISTORY_ENDPOINT_URL ? { url: HISTORY_ENDPOINT_URL } : null,
};

export const handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };
  const monitor = monitorProxyRequest(event);

  const endpoint = event.queryStringParameters?.endpoint ?? "get-state";
  const target = Object.hasOwn(ENDPOINTS, endpoint) ? ENDPOINTS[endpoint] : null;
  if (!target) {
    const statusCode = endpoint === "get-history" ? 501 : 404;
    const detail = endpoint === "get-history"
      ? "History API endpoint is not configured. Set API_GET_HISTORY_URL to the exact backend history endpoint URL."
      : "Unknown API endpoint.";
    monitor.emit({
      eventType: "security_event",
      category: "unauthorized_access",
      severity: "medium",
      action: "Unknown API endpoint",
      message: detail,
      httpStatus: statusCode,
    });
    void flushDueRetries();
    return {
      statusCode,
      headers,
      body: JSON.stringify({ detail }),
    };
  }

  const requestBody = target.body ?? event.body;
  if (!target.body) {
    try {
      JSON.parse(requestBody ?? "");
    } catch {
      monitor.emit({
        eventType: "api_error",
        category: "invalid_request",
        severity: "medium",
        action: "JSON request validation",
        message: "A valid JSON request body is required.",
        httpStatus: 400,
      });
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ detail: "A valid JSON request body is required." }),
      };
    }
  }

  try {
    const response = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: requestBody,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    const body = await response.text();

    if (!response.ok) {
      const isUpstreamFailure = response.status >= 500;
      const isSecurityStatus = response.status === 401 || response.status === 403;
      monitor.emit({
        eventType: isUpstreamFailure ? "server_error" : isSecurityStatus ? "security_event" : "api_error",
        category: isUpstreamFailure || response.status === 504
          ? "device_communication"
          : isSecurityStatus ? "unauthorized_access" : "api_failure",
        severity: isUpstreamFailure ? "critical" : isSecurityStatus ? "high" : "medium",
        immediate: isUpstreamFailure,
        action: "Upstream API call",
        message: `Upstream endpoint responded with HTTP ${response.status}`,
        endpoint: target.url,
        httpStatus: response.status,
      });
      void flushDueRetries();
    }
    return {
      statusCode: response.status,
      headers: {
        ...headers,
        ...(response.headers.get("content-type")
          ? { "Content-Type": response.headers.get("content-type") }
          : {}),
      },
      body,
    };
  } catch (error) {
    const isTimeout = error?.name === "TimeoutError" || error?.name === "AbortError";
    console.error("Failed to proxy API request:", error);
    monitor.emit({
      eventType: "device_communication",
      category: "device_communication",
      severity: isTimeout ? "high" : "critical",
      immediate: !isTimeout,
      action: isTimeout ? "Upstream API request timeout" : "Upstream API request",
      message: isTimeout
        ? `Upstream request timed out after ${API_TIMEOUT_MS}ms`
        : `Unable to reach the water state service: ${error?.message || "network error"}`,
      endpoint: target.url,
      httpStatus: isTimeout ? 504 : 502,
    });
    void flushDueRetries();
    return {
      statusCode: isTimeout ? 504 : 502,
      headers,
      body: JSON.stringify({
        detail: isTimeout
          ? "The water state service timed out."
          : "Unable to reach the water state service.",
      }),
    };
  }
};
