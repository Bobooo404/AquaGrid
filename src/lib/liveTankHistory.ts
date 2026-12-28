import type { TankKind } from "../data/tankStatus";

export type LiveHistoryRange = "30m" | "day" | "week" | "month" | "year";

export interface TankLevelSample {
  timestamp: number;
  levels: Record<TankKind, number>;
  valveStatus: Record<TankKind, string>;
}

interface TankLevelBucket {
  timestamp: number;
  count: number;
  totals: Record<TankKind, number>;
  valveStatus: Record<TankKind, string>;
}

export interface LocalTankHistory {
  version: 1;
  samples: TankLevelSample[];
  fiveMinute: TankLevelBucket[];
  hourly: TankLevelBucket[];
  sixHourly: TankLevelBucket[];
  daily: TankLevelBucket[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH_RETENTION = 32 * DAY;
const YEAR_RETENTION = 367 * DAY;

export const LIVE_HISTORY_RANGES: {
  value: LiveHistoryRange;
  label: string;
  resolution: string;
}[] = [
  { value: "30m", label: "Last 30 min", resolution: "live samples" },
  { value: "day", label: "Day", resolution: "5-minute averages" },
  { value: "week", label: "Week", resolution: "hourly averages" },
  { value: "month", label: "Month", resolution: "6-hour averages" },
  { value: "year", label: "Year", resolution: "daily averages" },
];

export function emptyLocalTankHistory(): LocalTankHistory {
  return {
    version: 1,
    samples: [],
    fiveMinute: [],
    hourly: [],
    sixHourly: [],
    daily: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLevelRecord(value: unknown): value is Record<TankKind, number> {
  return isRecord(value) &&
    ["flushing", "domestic", "drinking"].every((kind) => {
      const level: unknown = value[kind];
      return typeof level === "number" && Number.isFinite(level) && level >= 0 && level <= 100;
    });
}

function isStatusRecord(value: unknown): value is Record<TankKind, string> {
  return isRecord(value) &&
    ["flushing", "domestic", "drinking"].every((kind) => typeof value[kind] === "string");
}

function isTotalsRecord(value: unknown, count: number): value is Record<TankKind, number> {
  return isRecord(value) &&
    ["flushing", "domestic", "drinking"].every((kind) => {
      const total: unknown = value[kind];
      return typeof total === "number" && Number.isFinite(total) && total >= 0 && total <= 100 * count;
    });
}

function parseSample(value: unknown): value is TankLevelSample {
  return isRecord(value) &&
    typeof value.timestamp === "number" &&
    Number.isFinite(value.timestamp) &&
    isLevelRecord(value.levels) &&
    isStatusRecord(value.valveStatus);
}

function parseBucket(value: unknown): value is TankLevelBucket {
  return isRecord(value) &&
    typeof value.timestamp === "number" &&
    Number.isFinite(value.timestamp) &&
    typeof value.count === "number" &&
    Number.isInteger(value.count) &&
    value.count > 0 &&
    isTotalsRecord(value.totals, value.count) &&
    isStatusRecord(value.valveStatus);
}

function isSampleArray(value: unknown): value is TankLevelSample[] {
  return Array.isArray(value) && value.every(parseSample);
}

function isBucketArray(value: unknown): value is TankLevelBucket[] {
  return Array.isArray(value) && value.every(parseBucket);
}

function isLocalTankHistory(value: unknown): value is LocalTankHistory {
  return isRecord(value) &&
    value.version === 1 &&
    isSampleArray(value.samples) &&
    isBucketArray(value.fiveMinute) &&
    isBucketArray(value.hourly) &&
    isBucketArray(value.sixHourly) &&
    isBucketArray(value.daily);
}

export function parseLocalTankHistory(serialized: string): LocalTankHistory {
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new Error("Saved tank history is not valid JSON.");
  }
  if (!isLocalTankHistory(value)) {
    throw new Error("Saved tank history has an unsupported or invalid format.");
  }

  return value;
}

function updateBuckets(
  buckets: TankLevelBucket[],
  sample: TankLevelSample,
  interval: number,
  cutoff: number,
): TankLevelBucket[] {
  const timestamp = Math.floor(sample.timestamp / interval) * interval;
  const index = buckets.findIndex((bucket) => bucket.timestamp === timestamp);
  const next = [...buckets];

  if (index >= 0) {
    const current = next[index];
    next[index] = {
      ...current,
      count: current.count + 1,
      totals: {
        flushing: current.totals.flushing + sample.levels.flushing,
        domestic: current.totals.domestic + sample.levels.domestic,
        drinking: current.totals.drinking + sample.levels.drinking,
      },
      valveStatus: sample.valveStatus,
    };
  } else {
    next.push({
      timestamp,
      count: 1,
      totals: { ...sample.levels },
      valveStatus: sample.valveStatus,
    });
  }

  return next
    .filter((bucket) => bucket.timestamp >= cutoff)
    .sort((left, right) => left.timestamp - right.timestamp);
}

export function appendTankLevelSample(
  history: LocalTankHistory,
  sample: TankLevelSample,
): LocalTankHistory {
  if (history.samples.some((item) => item.timestamp === sample.timestamp)) return history;

  const cutoff = sample.timestamp - 30 * MINUTE;
  return {
    version: 1,
    samples: [...history.samples.filter((item) => item.timestamp >= cutoff), sample],
    fiveMinute: updateBuckets(history.fiveMinute, sample, 5 * MINUTE, sample.timestamp - DAY),
    hourly: updateBuckets(history.hourly, sample, HOUR, sample.timestamp - WEEK),
    sixHourly: updateBuckets(history.sixHourly, sample, 6 * HOUR, sample.timestamp - MONTH_RETENTION),
    daily: updateBuckets(history.daily, sample, DAY, sample.timestamp - YEAR_RETENTION),
  };
}

function calendarCutoff(range: LiveHistoryRange, now: number): number {
  if (range === "30m") return now - 30 * MINUTE;
  if (range === "day") return now - DAY;
  if (range === "week") return now - WEEK;

  const cutoff = new Date(now);
  const day = cutoff.getDate();
  cutoff.setDate(1);
  if (range === "month") cutoff.setMonth(cutoff.getMonth() - 1);
  else cutoff.setFullYear(cutoff.getFullYear() - 1);
  const lastDay = new Date(cutoff.getFullYear(), cutoff.getMonth() + 1, 0).getDate();
  cutoff.setDate(Math.min(day, lastDay));
  return cutoff.getTime();
}

export function getTankHistoryForRange(
  history: LocalTankHistory,
  range: LiveHistoryRange,
  now: number = Date.now(),
): TankLevelSample[] {
  const source: TankLevelSample[] = range === "30m"
    ? history.samples
    : (range === "day"
      ? history.fiveMinute
      : range === "week"
        ? history.hourly
        : range === "month"
          ? history.sixHourly
          : history.daily
    ).map((bucket) => ({
      timestamp: bucket.timestamp,
      levels: {
        flushing: bucket.totals.flushing / bucket.count,
        domestic: bucket.totals.domestic / bucket.count,
        drinking: bucket.totals.drinking / bucket.count,
      },
      valveStatus: bucket.valveStatus,
    }));

  const cutoff = calendarCutoff(range, now);
  return source.filter((sample) => sample.timestamp >= cutoff && sample.timestamp <= now);
}
