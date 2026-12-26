import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Circle, Sliders, AlertTriangle, CheckCircle2, AlertCircle, Lock } from "lucide-react";
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend,
} from "recharts";
import {
  type Building,
  type Tank,
  type TankThresholdUpdate,
} from "../data/mockData";
import type { Role } from "../auth/auth";
import type { StateRefreshFeedback } from "../hooks/useSimulation";
import TankGrid from "../components/TankGrid";

interface BuildingDetailProps {
  building: Building;
  role: Role;
  onBack: () => void;
  onToggleValve: (buildingId: string, valveId: string, status: "open" | "closed") => void | Promise<void>;
  onSaveThresholds: (buildingId: string, updates: TankThresholdUpdate[]) => void | Promise<void>;
  isSavingThresholds?: boolean;
  thresholdFeedback?: StateRefreshFeedback | null;
  isChangingValve?: boolean;
  valveFeedback?: StateRefreshFeedback | null;
}

const tankSeriesColors = ["var(--accent-cyan)", "#10b981", "#f59e0b", "#8b5cf6"];

type HistoryRange = "30min" | "day" | "week" | "month" | "year";

const HISTORY_RANGES: {
  key: HistoryRange;
  label: string;
  period: string;
  points: number;
  stepMs: number;
  spread: number;
  slope: number;
}[] = [
  { key: "30min", label: "30 Min", period: "Last 30 min", points: 30, stepMs: 60_000, spread: 20, slope: 0.3 },
  { key: "day", label: "Day", period: "Last Day", points: 24, stepMs: 3_600_000, spread: 24, slope: 0.8 },
  { key: "week", label: "Week", period: "Last Week", points: 7, stepMs: 86_400_000, spread: 30, slope: 1.5 },
  { key: "month", label: "Month", period: "Last Month", points: 30, stepMs: 86_400_000, spread: 34, slope: 0.7 },
  { key: "year", label: "Year", period: "Last Year", points: 12, stepMs: 2_629_800_000, spread: 40, slope: 1.2 },
];

const getRangeConfig = (key: HistoryRange) => HISTORY_RANGES.find((range) => range.key === key) ?? HISTORY_RANGES[1];

const hashString = (value: string) => {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

const seededRandom = (seed: number) => {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
};

const formatRangeTime = (range: HistoryRange, date: Date) => {
  if (range === "30min" || range === "day") {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  if (range === "week") return date.toLocaleDateString([], { weekday: "short" });
  if (range === "month") return date.toLocaleDateString([], { day: "2-digit", month: "short" });
  return date.toLocaleDateString([], { month: "short" });
};

function generateHistory(tanks: Tank[], range: HistoryRange) {
  const config = getRangeConfig(range);
  const now = Date.now();
  return Array.from({ length: config.points }, (_, i) => {
    const timestamp = now - (config.points - 1 - i) * config.stepMs;
    const point: Record<string, string | number> = {
      time: formatRangeTime(range, new Date(timestamp)),
    };
    tanks.forEach((tank, index) => {
      const random = seededRandom(hashString(`${tank.id}|${range}|${i}`));
      const trend = (i - (config.points - 1)) * config.slope * (index % 2 === 0 ? 1 : -1);
      const spread = Math.max(4, config.spread - index * 4);
      const level = Math.max(
        0,
        Math.min(100, tank.currentLevel + trend + (random() - 0.5) * spread),
      );
      point[tank.id] = Number(level.toPrecision(3));
    });
    return point;
  });
}

const tankCategory = (name: string) => name.replace(/\s+tank$/i, "").trim().toLowerCase();

const CONFIRM_PIN = "1111";

export default function BuildingDetail({
  building,
  role,
  onBack,
  onToggleValve,
  onSaveThresholds,
  isSavingThresholds = false,
  thresholdFeedback = null,
  isChangingValve = false,
  valveFeedback = null,
}: BuildingDetailProps) {
  const isAdmin = role === "admin";
  const [confirmValve, setConfirmValve] = useState<string | null>(null);
  const [confirmThresholdSave, setConfirmThresholdSave] = useState(false);
  const [thresholdValidationError, setThresholdValidationError] = useState<string | null>(null);
  const [historyRange, setHistoryRange] = useState<HistoryRange>("day");
  const [pinAction, setPinAction] = useState<
    | { type: "thresholds" }
    | { type: "valve"; valveId: string; status: "open" | "closed" }
    | null
  >(null);
  const [pinValue, setPinValue] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [thresholds, setThresholds] = useState<Record<string, number>>(() =>
    Object.fromEntries(
      building.tanks.flatMap((tank) => [
        [`${tank.id}-low`, tank.lowThreshold],
        [`${tank.id}-high`, tank.highThreshold],
      ]),
    ),
  );

  const openPinPrompt = (action: NonNullable<typeof pinAction>) => {
    setPinValue("");
    setPinError(null);
    setPinAction(action);
  };

  const closePinPrompt = () => {
    setPinAction(null);
    setPinValue("");
    setPinError(null);
  };

  const handlePinConfirm = async () => {
    if (pinValue !== CONFIRM_PIN) {
      setPinError("Incorrect PIN. Changes were not applied.");
      return;
    }
    const action = pinAction;
    closePinPrompt();
    if (!action) return;
    if (action.type === "thresholds") {
      await saveThresholds();
      return;
    }
    await onToggleValve(building.id, action.valveId, action.status);
  };

  const installedTanks = useMemo(
    () =>
      building.tanks.filter(
        (tank) => !tank.installationStatus || tank.installationStatus === "installed",
      ),
    [building.tanks],
  );
  const tankForValve = (valveName: string) =>
    building.tanks.find(
      (tank) => tank.name.toLowerCase() === valveName.replace(/\s+valve$/i, "").toLowerCase(),
    );
  const [historySamples, setHistorySamples] = useState<Record<string, { t: number; level: number }[]>>({});

  useEffect(() => {
    if (installedTanks.length === 0) return;
    const now = Date.now();
    setHistorySamples((prev) => {
      const next = { ...prev };
      for (const tank of installedTanks) {
        const key = tankCategory(tank.name) || tank.id;
        const prevArr = next[key] ?? [];
        const last = prevArr[prevArr.length - 1];
        // record when level changes or first sample; also throttle to 30s
        if (!last || last.level !== tank.currentLevel || now - last.t > 30000) {
          const arr = [...prevArr, { t: now, level: tank.currentLevel }].slice(-400);
          next[key] = arr;
        }
      }
      return next;
    });
  }, [installedTanks]);

  const history = useMemo(() => {
    const config = getRangeConfig(historyRange);
    const now = Date.now();
    const start = now - (config.points - 1) * config.stepMs;
    return Array.from({ length: config.points }, (_, i) => {
      const timestamp = start + i * config.stepMs;
      const point: Record<string, string | number> = {
        time: formatRangeTime(historyRange, new Date(timestamp)),
      };
      for (const tank of installedTanks) {
        const key = tankCategory(tank.name) || tank.id;
        const samples = historySamples[key] ?? [];
        // find latest sample at or before timestamp
        let chosen: { t: number; level: number } | null = null;
        for (let s = samples.length - 1; s >= 0; s--) {
          if (samples[s].t <= timestamp) { chosen = samples[s]; break; }
        }
        // fallback to earliest sample after, or current level
        if (!chosen) chosen = samples.find((s) => s.t >= timestamp) ?? null;
        const level = chosen ? chosen.level : tank.currentLevel;
        point[tank.id] = Number(Math.max(0, Math.min(100, level)).toPrecision(3));
      }
      return point;
    });
  }, [installedTanks, historyRange, historySamples]);

  const saveThresholds = async () => {
    const updates: TankThresholdUpdate[] = building.tanks.map((tank) => ({
      tankId: tank.id,
      low: thresholds[`${tank.id}-low`] ?? tank.lowThreshold,
      high: thresholds[`${tank.id}-high`] ?? tank.highThreshold,
    }));
    if (updates.length === 0) return;

    const invalid = updates.find((update) =>
      !Number.isInteger(update.low) || update.low < 0 || update.low > 50 ||
      !Number.isInteger(update.high) || update.high < 50 || update.high > 100,
    );
    if (invalid) {
      setThresholdValidationError("Low must be 0–50 and High must be 50–100 (whole numbers).");
      return;
    }

    setThresholdValidationError(null);
    await onSaveThresholds(building.id, updates);
  };

  const cardStyle = { background: "var(--bg-card)", border: "1px solid var(--border)", boxShadow: "0 1px 8px var(--surface-shadow-soft)" };
  const rowStyle  = { background: "var(--bg-primary)", border: "1px solid var(--border)" };

  return (
    <div className="flex min-w-0 flex-col gap-6 p-6 max-sm:gap-4 max-sm:p-4 h-full overflow-y-auto" style={{ background: "var(--bg-primary)" }}>
      {/* Header */}
      <div>
        <button onClick={onBack} className="flex items-center gap-2 text-sm transition-colors hover:opacity-80 w-fit px-3 py-1.5 rounded-xl" style={{ background: "var(--info-surface)", color: "var(--accent-cyan)" }}>
          <ArrowLeft size={16} /> Back
        </button>
        <div className="flex items-center justify-between gap-4 flex-wrap mt-3">
          <h1 className="text-xl font-bold" style={{ color: "var(--text-primary)" }}>{building.name}</h1>
          <div className="text-xs font-mono" style={{ color: "var(--text-muted)" }}>
            Last updated: {building.lastUpdated.toLocaleTimeString()}
          </div>
        </div>
      </div>

      {/* Tank status */}
      <div className="flex flex-col gap-3">
        <h2 className="text-xs font-mono uppercase tracking-widest" style={{ color: "var(--text-muted)" }}>Tank Status</h2>
        <TankGrid building={building} />
      </div>

      {/* Valve Controls */}
      {isAdmin && (
      <div className="min-w-0 rounded-2xl p-4 sm:p-5" style={cardStyle}>
        <h2 className="text-xs font-mono uppercase tracking-widest mb-3" style={{ color: "var(--text-muted)" }}>Valve Controls</h2>
        <div className="flex flex-col gap-2">
          {building.valves.map((valve) => {
            const installationStatus = tankForValve(valve.name)?.installationStatus ?? "installed";
            const isInstallLocked = installationStatus !== "installed";
            const statusLabel = isInstallLocked
              ? installationStatus === "under-installation" ? "UNDER INSTALLATION" : "NOT INSTALLED"
              : valve.status === "stuck"
                ? "STUCK"
                : valve.status === "open"
                  ? "CLOSE"
                  : "OPEN";
            return (
              <div key={valve.id} className="w-full min-w-0 rounded-xl p-3" style={rowStyle}>
                <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-[1.1fr_0.8fr_0.8fr_1fr] xl:items-center">
                  <div className="min-w-0">
                    <div className="text-[10px] font-mono uppercase mb-1" style={{ color: "var(--text-muted)" }}>Valve Name</div>
                    <div className="text-xs sm:text-[14px] font-semibold break-words" style={{ color: "var(--text-primary)" }}>
                      {valve.name}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] font-mono uppercase mb-1" style={{ color: "var(--text-muted)" }}>Current Status</div>
                    <div className="flex items-center gap-1.5 text-xs sm:text-[14px] font-mono font-bold break-words" style={{
                      color: valve.status === "open" ? "#10b981" : valve.status === "stuck" ? "var(--danger-text)" : "var(--text-secondary)",
                    }}>
                      <Circle size={7} fill="currentColor" />
                      {valve.status.toUpperCase()}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] font-mono uppercase mb-1" style={{ color: "var(--text-muted)" }}>Control Mode</div>
                    <div className="text-xs sm:text-[14px] font-mono break-words" style={{ color: "var(--text-secondary)" }}>
                      {valve.manualOverride ? "MANUAL" : "AUTO"}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] font-mono uppercase mb-2" style={{ color: "var(--text-muted)" }}>Click to Open/Close</div>
                    <button
                      onClick={() => setConfirmValve(valve.id)}
                      disabled={valve.status === "stuck" || isInstallLocked || isChangingValve}
                      className="w-full min-w-0 whitespace-normal break-words px-2 py-2 rounded-lg text-xs sm:text-[14px] font-mono font-bold leading-tight transition-all sm:px-3"
                      style={{
                        background: isInstallLocked || valve.status === "stuck"
                          ? "var(--bg-neutral)"
                          : valve.status === "open"
                            ? "var(--close-surface)"
                            : "var(--success-surface)",
                        color: isInstallLocked
                          ? "var(--text-muted)"
                          : valve.status === "open"
                            ? "var(--close-text)"
                            : valve.status === "stuck"
                              ? "var(--danger-text)"
                              : "var(--success-text)",
                        border: `1px solid ${
                          isInstallLocked
                            ? "var(--border)"
                            : valve.status === "open"
                              ? "var(--close-border)"
                              : valve.status === "stuck"
                                ? "var(--danger-border)"
                                : "var(--success-border)"
                        }`,
                        cursor: valve.status === "stuck" || isInstallLocked ? "not-allowed" : "pointer",
                      }}
                      title={isInstallLocked ? "Valve controls are unavailable until the tank is installed" : undefined}
                    >
                      {statusLabel}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        </div>
      )}

      {isAdmin && valveFeedback && (
        <div
          className="flex items-center gap-2 text-xs font-mono px-3 py-2 rounded-xl"
          style={{
            background: valveFeedback.type === "success" ? "var(--success-surface)" : "var(--danger-surface)",
            color: valveFeedback.type === "success" ? "var(--success-text)" : "var(--danger-text)",
            border: `1px solid ${valveFeedback.type === "success" ? "var(--success-border)" : "var(--danger-border)"}`,
          }}
        >
          {valveFeedback.type === "success" ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
          <span>{valveFeedback.message}</span>
        </div>
      )}

      {isAdmin && (
      <div className="flex flex-col gap-6">
        {/* Tank Level History - stretched full width */}
        {installedTanks.length > 0 && (
        <div className="order-2 rounded-2xl p-5" style={cardStyle}>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-xs font-mono uppercase tracking-widest" style={{ color: "var(--text-muted)" }}>
                Tank Level History
              </h2>
              <p className="mt-0.5 text-[10px] font-mono uppercase tracking-wider" style={{ color: "var(--text-secondary)" }}>
                {getRangeConfig(historyRange).period}
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {HISTORY_RANGES.map((range) => {
                const isActive = range.key === historyRange;
                return (
                  <button
                    key={range.key}
                    onClick={() => setHistoryRange(range.key)}
                    className="px-2.5 py-1 rounded-lg text-[10px] font-mono font-bold uppercase tracking-wider transition-colors"
                    style={{
                      background: isActive ? "var(--info-surface)" : "var(--bg-subtle)",
                      color: isActive ? "var(--accent-cyan)" : "var(--text-muted)",
                      border: `1px solid ${isActive ? "var(--accent-cyan)" : "var(--border-strong)"}`,
                      cursor: "pointer",
                    }}
                  >
                    {range.label}
                  </button>
                );
              })}
            </div>
          </div>
          <ResponsiveContainer width="100%" height={220}>
            <LineChart data={history}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="time" tick={{ fill: "var(--text-muted)", fontSize: 10, fontFamily: "monospace" }} interval="preserveStartEnd" minTickGap={12} axisLine={{ stroke: "var(--border)" }} tickLine={false} />
              <YAxis width={42} domain={[0, 80]} ticks={[0, 20, 40, 60, 80]} tick={{ fill: "var(--text-muted)", fontSize: 10, fontFamily: "monospace" }} axisLine={{ stroke: "var(--border)" }} tickLine={false} tickFormatter={(v) => `${v}%`} />
              <Tooltip contentStyle={{ background: "var(--bg-card)", border: "1px solid var(--border-strong)", borderRadius: 12, fontSize: 12 }} labelStyle={{ color: "var(--text-secondary)", fontFamily: "monospace" }} />
              <Legend wrapperStyle={{ fontSize: 11, fontFamily: "monospace" }} />
              {installedTanks.map((tank, index) => (
                <Line
                  key={tank.id}
                  type="monotone"
                  dataKey={tank.id}
                  stroke={tankSeriesColors[index % tankSeriesColors.length]}
                  strokeWidth={2}
                  dot={false}
                  name={`${tank.name} %`}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
        )}
        {installedTanks.length === 0 && (
          <div className="order-2 rounded-2xl p-5 text-sm" style={{ ...cardStyle, color: "var(--text-muted)" }}>
            Tank history is unavailable because no tanks are installed in this building.
          </div>
        )}

        {/* Thresholds */}
        <div className="order-1 min-w-0 rounded-2xl p-4 sm:p-5" style={cardStyle}>
            <h2 className="text-[12.36px] font-mono uppercase tracking-widest mb-4 flex items-center gap-2" style={{ color: "var(--text-muted)" }}>
              <Sliders size={14} /> Threshold Settings
            </h2>
            <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-x-3 gap-y-4 sm:gap-4">
              {building.tanks.flatMap((tank) => [
                { label: `${tank.name} Low %`, key: `${tank.id}-low`, color: "var(--warning-text)", bg: "var(--warning-surface)", border: "var(--warning-border)", min: 0, max: 50 },
                { label: `${tank.name} High %`, key: `${tank.id}-high`, color: "var(--accent-cyan)", bg: "var(--info-surface)", border: "var(--accent-cyan)", min: 50, max: 100 },
              ]).map((field) => (
                <div key={field.key} className="min-w-0">
                  <label className="mb-1 block min-h-[2.5em] text-[10px] leading-tight sm:text-[12.36px] font-mono" style={{ color: "var(--text-muted)" }}>{field.label}</label>
                  <input
                    type="number"
                    value={thresholds[field.key] ?? 0}
                    onChange={(e) => {
                      setThresholds((prev) => ({ ...prev, [field.key]: Number(e.target.value) }));
                      setThresholdValidationError(null);
                    }}
                    min={field.min} max={field.max} step="1"
                    className="w-full min-w-0 px-2 py-2 sm:px-3 rounded-xl text-[12px] sm:text-[14.42px] font-mono outline-none"
                    style={{ background: field.bg, border: `1px solid ${field.border}`, color: field.color }}
                  />
                </div>
              ))}
            </div>
            {building.tanks.length > 0 ? (
              <div className="mt-4 flex flex-col items-start gap-2">
                <button
                  onClick={() => setConfirmThresholdSave(true)}
                  disabled={isSavingThresholds}
                  className="px-4 py-2 rounded-xl text-[14.42px] font-mono font-bold text-white transition-all hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                  style={{ background: "linear-gradient(90deg, var(--accent-cyan), var(--accent-blue))" }}
                >
                  {isSavingThresholds ? "Saving..." : "Save Thresholds"}
                </button>
                {thresholdValidationError && (
                  <span className="flex items-center gap-1.5 text-[12.36px] font-mono" style={{ color: "var(--danger-text)" }}>
                    <AlertCircle size={13} /> {thresholdValidationError}
                  </span>
                )}
                {thresholdFeedback && (
                  <span
                    className="flex items-center gap-1.5 text-[12.36px] font-mono"
                    style={{ color: thresholdFeedback.type === "success" ? "var(--success-text)" : "var(--danger-text)" }}
                  >
                    {thresholdFeedback.type === "success" ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                    {thresholdFeedback.message}
                  </span>
                )}
              </div>
            ) : (
              <p className="text-[14.42px]" style={{ color: "var(--text-muted)" }}>
                Threshold settings are unavailable because no tanks are installed.
              </p>
            )}
          </div>
        </div>
      )}

      {isAdmin && confirmThresholdSave && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: "rgba(30,58,138,0.15)", backdropFilter: "blur(4px)" }}>
          <div className="w-full max-w-sm mx-4 rounded-2xl p-6 alert-enter" style={{ background: "var(--bg-card)", border: "1px solid var(--border-strong)", boxShadow: "0 16px 48px var(--surface-shadow-strong)" }}>
            <h3 className="text-base font-semibold mb-2" style={{ color: "var(--text-primary)" }}>Save changes?</h3>
            <p className="text-sm mb-6" style={{ color: "var(--text-secondary)" }}>
              {`Apply the updated tank thresholds for ${building.name}?`}
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => {
                  setThresholds(Object.fromEntries(
                    building.tanks.flatMap((tank) => [
                      [`${tank.id}-low`, tank.lowThreshold],
                      [`${tank.id}-high`, tank.highThreshold],
                    ]),
                  ));
                  setThresholdValidationError(null);
                  setConfirmThresholdSave(false);
                }}
                className="flex-1 px-4 py-2 rounded-xl text-sm font-mono transition-colors"
                style={{ background: "var(--bg-primary)", border: "1px solid var(--border-strong)", color: "var(--text-secondary)" }}
              >
                No
              </button>
              <button
                onClick={() => {
                  setConfirmThresholdSave(false);
                  openPinPrompt({ type: "thresholds" });
                }}
                disabled={isSavingThresholds}
                className="flex-1 px-4 py-2 rounded-xl text-sm font-mono font-bold text-white transition-all hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                style={{ background: "linear-gradient(90deg, var(--accent-cyan), var(--accent-blue))" }}
              >
                {isSavingThresholds ? "Saving..." : "Yes, save"}
              </button>
            </div>
          </div>
        </div>
      )}

      {isAdmin && pinAction && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: "rgba(30,58,138,0.15)", backdropFilter: "blur(4px)" }}>
          <div className="w-full max-w-sm mx-4 rounded-2xl p-6 alert-enter" style={{ background: "var(--bg-card)", border: "1px solid var(--border-strong)", boxShadow: "0 16px 48px var(--surface-shadow-strong)" }}>
            <div className="flex items-center gap-3 mb-4">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl" style={{ background: "var(--info-surface)", color: "var(--accent-cyan)" }}>
                <Lock size={18} />
              </div>
              <div>
                <h3 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>Enter 4-digit PIN</h3>
                <p className="text-xs" style={{ color: "var(--text-muted)" }}>
                  {pinAction.type === "thresholds" ? "Confirm threshold changes" : "Confirm valve control action"}
                </p>
              </div>
            </div>
            <p className="text-sm mb-4" style={{ color: "var(--text-secondary)" }}>
              Enter the 4-digit password to apply this change.
            </p>
            <input
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={4}
              autoFocus
              value={pinValue}
              onChange={(e) => {
                const next = e.target.value.replace(/\D/g, "").slice(0, 4);
                setPinValue(next);
                if (pinError) setPinError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && pinValue.length === 4 && !isSavingThresholds && !isChangingValve) {
                  void handlePinConfirm();
                }
              }}
              placeholder="••••"
              className="w-full px-4 py-3 rounded-xl text-center text-lg font-mono tracking-[0.5em] outline-none"
              style={{ background: "var(--bg-primary)", border: `1px solid ${pinError ? "var(--danger-border)" : "var(--border-strong)"}`, color: "var(--text-primary)" }}
            />
            {pinError && (
              <div className="mt-2 flex items-center gap-1.5 text-xs font-mono" style={{ color: "var(--danger-text)" }}>
                <AlertCircle size={13} /> {pinError}
              </div>
            )}
            <div className="flex gap-3 mt-6">
              <button
                onClick={closePinPrompt}
                className="flex-1 px-4 py-2 rounded-xl text-sm font-mono transition-colors"
                style={{ background: "var(--bg-primary)", border: "1px solid var(--border-strong)", color: "var(--text-secondary)" }}
              >
                Cancel
              </button>
              <button
                onClick={() => void handlePinConfirm()}
                disabled={pinValue.length !== 4 || isSavingThresholds || isChangingValve}
                className="flex-1 px-4 py-2 rounded-xl text-sm font-mono font-bold text-white transition-all hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                style={{ background: "linear-gradient(90deg, var(--accent-cyan), var(--accent-blue))" }}
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Modal */}
      {isAdmin && confirmValve && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: "rgba(30,58,138,0.15)", backdropFilter: "blur(4px)" }}>
          <div className="rounded-2xl p-6 max-w-sm w-full mx-4 alert-enter" style={{ background: "var(--bg-card)", border: "1px solid var(--border-strong)", boxShadow: "0 16px 48px var(--surface-shadow-strong)" }}>
            <div className="flex items-center gap-3 mb-4">
              <AlertTriangle size={20} style={{ color: "var(--warning-text)" }} />
              <h3 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>Manual Override</h3>
            </div>
            <p className="text-sm mb-6" style={{ color: "var(--text-secondary)" }}>
              {`Toggle valve override for "${building.valves.find((v) => v.id === confirmValve)?.name}" in ${building.name}?`}
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => setConfirmValve(null)}
                className="flex-1 px-4 py-2 rounded-xl text-sm font-mono hover:bg-blue-50 transition-colors"
                style={{ background: "var(--bg-primary)", border: "1px solid var(--border-strong)", color: "var(--text-secondary)" }}
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  if (confirmValve) {
                    const valve = building.valves.find((item) => item.id === confirmValve);
                    if (valve) {
                      const nextStatus = valve.status === "open" ? "closed" : "open";
                      setConfirmValve(null);
                      openPinPrompt({ type: "valve", valveId: confirmValve, status: nextStatus });
                      return;
                    }
                  }
                  setConfirmValve(null);
                }}
                disabled={isChangingValve}
                className="flex-1 px-4 py-2 rounded-xl text-sm font-mono font-bold text-white transition-all hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                style={{ background: "linear-gradient(90deg, var(--accent-cyan), var(--accent-blue))" }}
              >
                {isChangingValve ? "Sending..." : "Confirm"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
