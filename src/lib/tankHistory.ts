/**
 * Historical tank water-level API contract and response normalization.
 *
 * Request (POST):
 *   { site_id, bldg_id, wing_id, tank_type, current_time, duration }
 *
 * Response:
 *   { tank_type, duration, start_time, end_time, total_records,
 *     data: [{ timestamp, water_level, valve_status }, ...] }
 *
 * Timezone convention (documented by the backend):
 *   - start_time / end_time carry explicit UTC offsets (e.g. "+00:00") and are
 *     parsed using those offsets.
 *   - Timestamps inside data[] may be offset-less; those are Asia/Kolkata
 *     (IST, UTC+05:30) wall-clock times, matching current_time's offset.
 *
 * Only real readings returned by the API are plotted. Invalid records are
 * skipped (never fabricated or interpolated).
 */

export type TankType = "FLUSHING" | "DOMESTIC" | "DRINKING";

export const TANK_TYPES: readonly TankType[] = ["FLUSHING", "DOMESTIC", "DRINKING"];

export interface TankHistoryRequest {
  site_id: string;
  bldg_id: string;
  wing_id: string;
  tank_type: TankType;
  current_time: string;
  duration: number;
}

export interface TankHistoryReading {
  /** Exact timestamp string as returned by the backend. */
  timestamp: string;
  /** Epoch milliseconds resolved using the backend's timezone convention. */
  epochMs: number;
  /** Readable IST date/time label for the X-axis. */
  label: string;
  waterLevel: number;
  /** Original valve status string, preserved verbatim (trimmed only). */
  valveStatus: string | null;
}

export interface TankHistoryResult {
  readings: TankHistoryReading[];
  totalRecords: number;
  skippedRecords: number;
  duration: number;
  tankType: string;
  startTime: string | null;
  endTime: string | null;
}

const IST_OFFSET = "+05:30";
const IST_OFFSET_MINUTES = 330;
const NAIVE_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
const NAIVE_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const HAS_TIMEZONE = /(?:Z|z|[+-]\d{2}:?\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Formats the current instant as an ISO timestamp with the backend's +05:30 offset. */
export function getCurrentTimeIst(now: Date = new Date()): string {
  const istWallClock = new Date(now.getTime() + IST_OFFSET_MINUTES * 60_000);
  return `${istWallClock.toISOString().slice(0, 19)}${IST_OFFSET}`;
}

/**
 * Resolves a backend timestamp to epoch milliseconds.
 * Explicit offsets (start_time / end_time / offset-bearing readings) are honoured;
 * offset-less readings are interpreted as IST (+05:30) per backend convention.
 */
export function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;

  if (HAS_TIMEZONE.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }

  const dateTime = NAIVE_DATE_TIME.exec(raw) ?? NAIVE_DATE_ONLY.exec(raw);
  if (!dateTime) return null;

  const [, y, m, d, hh = "00", mm = "00", ss = "00"] = dateTime;
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  const hour = Number(hh);
  const minute = Number(mm);
  const second = Number(ss);
  if (
    month < 1 || month > 12 ||
    day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59
  ) return null;

  const iso = `${y}-${m}-${d}T${hh}:${mm}:${ss}${IST_OFFSET}`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;

  // Reject impossible calendar dates such as 2026-02-30.
  const check = new Date(ms + IST_OFFSET_MINUTES * 60_000);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) return null;

  return ms;
}

export function formatIstLabel(epochMs: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(epochMs)).replace(",", "");
}

function readMetadataString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readMetadataNumber(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Validates the API envelope and maps only valid historical readings.
 * Throws on HTTP/network errors, invalid JSON, or unexpected response formats.
 */
export function parseHistoryResponse(payload: unknown, requestedDuration: number): TankHistoryResult {
  if (!isRecord(payload)) {
    throw new Error("Unexpected history response: expected a JSON object.");
  }
  if (!Array.isArray(payload.data)) {
    throw new Error("Unexpected history response: missing or invalid \"data\" array.");
  }

  const readings: TankHistoryReading[] = [];
  let skippedRecords = 0;

  payload.data.forEach((item: unknown) => {
    if (!isRecord(item)) {
      skippedRecords += 1;
      return;
    }

    const timestamp = item.timestamp;
    const epochMs = parseTimestamp(timestamp);
    const waterLevel = item.water_level;
    if (
      epochMs === null ||
      typeof timestamp !== "string" ||
      typeof waterLevel !== "number" ||
      !Number.isFinite(waterLevel) ||
      waterLevel < 0 ||
      waterLevel > 100
    ) {
      skippedRecords += 1;
      return;
    }

    const rawValve = item.valve_status;
    const valveStatus = typeof rawValve === "string" && rawValve.trim()
      ? rawValve.trim()
      : null;

    readings.push({
      timestamp,
      epochMs,
      label: formatIstLabel(epochMs),
      waterLevel,
      valveStatus,
    });
  });

  readings.sort((a, b) => a.epochMs - b.epochMs);

  const totalRecords = readMetadataNumber(payload, "total_records") ?? readings.length + skippedRecords;
  const duration = readMetadataNumber(payload, "duration") ?? requestedDuration;

  return {
    readings,
    totalRecords,
    skippedRecords,
    duration,
    tankType: readMetadataString(payload, "tank_type") ?? "",
    startTime: readMetadataString(payload, "start_time"),
    endTime: readMetadataString(payload, "end_time"),
  };
}

/** Same-origin proxy path for the configured history endpoint. */
export function getHistoryEndpoint(): string {
  return import.meta.env.PROD
    ? "/.netlify/functions/api-proxy?endpoint=get-history"
    : "/api/get-history";
}

export async function fetchTankHistory(
  request: TankHistoryRequest,
  signal?: AbortSignal,
): Promise<TankHistoryResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const response = await fetch(getHistoryEndpoint(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      credentials: "same-origin",
      body: JSON.stringify(request),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      let detail = `History request failed (HTTP ${response.status}).`;
      try {
        const parsed: unknown = text ? JSON.parse(text) : null;
        if (isRecord(parsed) && typeof parsed.detail === "string" && parsed.detail.trim()) {
          detail = parsed.detail;
        }
      } catch {
        // Keep the HTTP status message.
      }
      throw new Error(detail);
    }

    let payload: unknown;
    try {
      payload = text.trim() ? JSON.parse(text) : null;
    } catch {
      throw new Error("Invalid JSON response from the history API.");
    }
    return parseHistoryResponse(payload, request.duration);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (controller.signal.aborted) {
      throw new Error("History request timed out. Please try again.");
    }
    if (error instanceof TypeError) {
      throw new Error("Could not reach the history API. Check your connection and try again.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener("abort", onExternalAbort);
  }
}

/** Maps the selected site label to the backend site ID. */
export function resolveSiteId(selectedSite: string | null): string {
  if (!selectedSite || !selectedSite.trim()) return "MAJ101";
  const site = selectedSite.trim();
  if (/majestique|kharadi|maj101/i.test(site)) return "MAJ101";
  return site.replace(/[^A-Za-z0-9_-]/g, "") || "MAJ101";
}

/** Maps the selected building to the backend building ID. */
export function resolveBuildingId(buildingName: string, buildingId: string): string {
  // Building D1 is the live backend-monitored building (bldg_id "D" in existing API config).
  if (/^building\s+d1$/i.test(buildingName.trim())) return "D";
  const match = /^building\s+([a-z0-9]+)/i.exec(buildingName.trim());
  return match ? match[1] : buildingId.replace(/[^A-Za-z0-9_-]/g, "") || "D";
}
