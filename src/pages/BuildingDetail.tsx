import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Circle, Sliders, AlertTriangle, CheckCircle2, AlertCircle, Lock, ChevronDown } from "lucide-react";
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend,
} from "recharts";
import {
  type Building,
  type TankThresholdUpdate,
} from "../data/mockData";
import type { Role } from "../auth/auth";
import type { StateRefreshFeedback } from "../hooks/useSimulation";
import { formatTimestamp, type TankKind } from "../data/tankStatus";
import {
  getTankHistoryForRange,
  LIVE_HISTORY_RANGES,
  type LiveHistoryRange,
  type LocalTankHistory,
} from "../lib/liveTankHistory";
import TankGrid from "../components/TankGrid";
import { reportIncident } from "../lib/errorReporter";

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
  stateRefreshFeedback: StateRefreshFeedback | null;
  lastStateUpdatedAt: Date | null;
  liveTankHistory: LocalTankHistory;
  tankHistoryStorageError: string | null;
}

interface LiveHistoryPoint {
  timestamp: number;
  label: string;
  flushing: number;
  domestic: number;
  drinking: number;
  valveStatus: Record<TankKind, string>;
  dataLabel: string;
}

const LIVE_TANKS: { kind: TankKind; label: string; color: string }[] = [
  { kind: "flushing", label: "Flushing", color: "#8b5cf6" },
  { kind: "domestic", label: "Domestic", color: "var(--accent-cyan)" },
  { kind: "drinking", label: "Drinking", color: "#10b981" },
];

function formatHistoryAxisLabel(timestamp: number, range: LiveHistoryRange): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");

  if (range === "30m" || range === "day") {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  if (range === "year") {
    return date.toLocaleDateString("en-GB", { month: "short", year: "2-digit" });
  }
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

interface LiveHistoryTooltipProps {
  active?: boolean;
  payload?: { dataKey?: string; value?: number; payload?: LiveHistoryPoint }[];
}

function LiveHistoryTooltip({ active, payload }: LiveHistoryTooltipProps) {
  if (!active || !payload?.length) return null;
  const point = payload[0];
  const sample = point?.payload;
  const tank = LIVE_TANKS.find((item) => item.kind === point?.dataKey);
  if (!sample || !tank || typeof point.value !== "number") return null;

  return (
    <div
      className="rounded-xl px-3 py-2 text-xs font-mono"
      style={{
        background: "var(--bg-card)",
        border: "1px solid var(--border-strong)",
        boxShadow: "0 8px 24px var(--surface-shadow)",
      }}
    >
      <div className="font-semibold" style={{ color: "var(--text-secondary)" }}>
        {formatTimestamp(new Date(sample.timestamp))}
      </div>
      <div className="mt-0.5 text-[10px]" style={{ color: "var(--text-muted)" }}>
        {sample.dataLabel}
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-4">
        <span style={{ color: tank.color }}>{tank.label}</span>
        <strong style={{ color: "var(--text-primary)" }}>{point.value}%</strong>
      </div>
    </div>
  );
}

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
  stateRefreshFeedback,
  lastStateUpdatedAt,
  liveTankHistory,
  tankHistoryStorageError,
}: BuildingDetailProps) {
  const isAdmin = role === "admin";
  const [confirmValve, setConfirmValve] = useState<string | null>(null);
  const [confirmThresholdSave, setConfirmThresholdSave] = useState(false);
  const [thresholdValidationError, setThresholdValidationError] = useState<string | null>(null);
  const [historyRange, setHistoryRange] = useState<LiveHistoryRange>("30m");
  const [selectedTanks, setSelectedTanks] = useState<TankKind[]>(() =>
    LIVE_TANKS.map((tank) => tank.kind),
  );
  const [historyNow, setHistoryNow] = useState(() => Date.now());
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
    const action = pinAction;
    if (pinValue !== CONFIRM_PIN) {
      setPinError("Incorrect PIN. Changes were not applied.");
      reportIncident({
        eventType: "security_event",
        severity: "medium",
        category: "confirmation_pin_failure",
        page: `buildings/${building.name}`,
        action: action?.type === "thresholds" ? "Confirm threshold changes (PIN)" : "Confirm valve control action (PIN)",
        message: "Incorrect PIN. Changes were not applied.",
        details: { buildingId: building.id },
        strikeTracked: true,
      });
      return;
    }
    closePinPrompt();
    if (!action) return;
    if (action.type === "thresholds") {
      await saveThresholds();
      return;
    }
    await onToggleValve(building.id, action.valveId, action.status);
  };

  const tankForValve = (valveName: string) =>
    building.tanks.find(
      (tank) => tank.name.toLowerCase() === valveName.replace(/\s+valve$/i, "").toLowerCase(),
    );
  const toggleTank = (kind: TankKind) => {
    setSelectedTanks((current) =>
      current.includes(kind) ? current.filter((tank) => tank !== kind) : [...current, kind],
    );
  };
  useEffect(() => {
    const interval = window.setInterval(() => setHistoryNow(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, []);

  const isLiveApiBuilding = building.name === "Building D1";
  const selectedHistoryRange = LIVE_HISTORY_RANGES.find((range) => range.value === historyRange)
    ?? LIVE_HISTORY_RANGES[0];
  const liveHistory = useMemo<LiveHistoryPoint[]>(
    () => isLiveApiBuilding
      ? getTankHistoryForRange(liveTankHistory, historyRange, historyNow).map((sample) => ({
          timestamp: sample.timestamp,
          label: formatHistoryAxisLabel(sample.timestamp, historyRange),
          flushing: sample.levels.flushing,
          domestic: sample.levels.domestic,
          drinking: sample.levels.drinking,
          valveStatus: sample.valveStatus,
          dataLabel: historyRange === "30m" ? "get-state sample" : selectedHistoryRange.resolution,
        }))
      : [],
    [historyNow, historyRange, isLiveApiBuilding, liveTankHistory, selectedHistoryRange.resolution],
  );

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
        {/* Live level samples from successful get-state responses */}
        <div className="order-2 rounded-2xl p-5" style={cardStyle}>
          <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-xs font-mono uppercase tracking-widest" style={{ color: "var(--text-muted)" }}>
                Live Tank Levels
              </h2>
              <p className="mt-0.5 text-[10px] font-mono uppercase tracking-wider" style={{ color: "var(--text-secondary)" }}>
                {liveHistory.length} points · {selectedHistoryRange.resolution} · {selectedHistoryRange.label} · saved in this browser
              </p>
              <p className="mt-0.5 text-[10px] font-mono" style={{ color: "var(--text-muted)" }}>
                {building.name}
                {isLiveApiBuilding && ` · ${lastStateUpdatedAt ? `Last API update ${formatTimestamp(lastStateUpdatedAt)}` : "No successful API update yet"}`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-[10px] font-mono uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
                Range
                <select
                  value={historyRange}
                  onChange={(event) => {
                    const range = LIVE_HISTORY_RANGES.find((option) => option.value === event.target.value);
                    if (range) setHistoryRange(range.value);
                  }}
                  aria-label="Tank graph time range"
                  className="rounded-lg px-2.5 py-1.5 text-[11px] font-mono outline-none"
                  style={{ background: "var(--bg-subtle)", border: "1px solid var(--border-strong)", color: "var(--text-primary)" }}
                >
                  {LIVE_HISTORY_RANGES.map((range) => (
                    <option key={range.value} value={range.value}>{range.label}</option>
                  ))}
                </select>
              </label>
              {isLiveApiBuilding && (
                <details className="relative">
                  <summary
                    className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[10px] font-mono font-bold uppercase tracking-wider"
                    style={{ background: "var(--info-surface)", color: "var(--accent-cyan)", border: "1px solid var(--accent-cyan)" }}
                  >
                    Tanks · {selectedTanks.length === LIVE_TANKS.length ? "All" : `${selectedTanks.length} selected`}
                    <ChevronDown size={12} />
                  </summary>
                  <div
                    className="absolute right-0 z-20 mt-2 min-w-40 rounded-xl p-2 shadow-lg"
                    style={{ background: "var(--bg-card)", border: "1px solid var(--border-strong)" }}
                  >
                    {LIVE_TANKS.map((tank) => (
                      <label
                        key={tank.kind}
                        className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-[var(--bg-card-hover)]"
                        style={{ color: "var(--text-primary)" }}
                      >
                        <input
                          type="checkbox"
                          checked={selectedTanks.includes(tank.kind)}
                          onChange={() => toggleTank(tank.kind)}
                          style={{ accentColor: tank.color }}
                        />
                        {tank.label}
                      </label>
                    ))}
                  </div>
                </details>
              )}
            </div>
          </div>

          {isLiveApiBuilding && tankHistoryStorageError && (
            <div
              role="alert"
              className="mb-3 flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-mono"
              style={{ background: "var(--warning-surface)", color: "var(--warning-text)", border: "1px solid var(--warning-border)" }}
            >
              <AlertCircle size={14} />
              {tankHistoryStorageError} Current readings remain available for this session.
            </div>
          )}

          {isLiveApiBuilding && stateRefreshFeedback?.type === "error" && (
            <div
              role="alert"
              className="mb-3 flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-mono"
              style={{ background: "var(--danger-surface)", color: "var(--danger-text)", border: "1px solid var(--danger-border)" }}
            >
              <AlertCircle size={14} />
              {stateRefreshFeedback.message}
              {liveHistory.length > 0 && " Showing previously saved samples."}
            </div>
          )}

          {liveHistory.length === 0 && (
            <div className="flex h-[220px] items-center justify-center text-center text-xs font-mono" style={{ color: "var(--text-muted)" }}>
              {isLiveApiBuilding
                ? `No saved readings for ${selectedHistoryRange.label.toLowerCase()} yet. Readings accumulate while the app is open; get-state cannot backfill older history.`
                : "No live get-state readings are mapped to this building. The live tank API currently feeds Building D1."}
            </div>
          )}

          {liveHistory.length > 0 && selectedTanks.length === 0 && (
            <div className="flex h-[220px] items-center justify-center text-center text-xs font-mono" style={{ color: "var(--text-muted)" }}>
              Select at least one tank to view its graph.
            </div>
          )}

          {liveHistory.length > 0 && selectedTanks.length > 0 && (
            <ResponsiveContainer width="100%" height={220}>
              <LineChart data={liveHistory}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                <XAxis dataKey="label" tick={{ fill: "var(--text-muted)", fontSize: 10, fontFamily: "monospace" }} interval="preserveStartEnd" minTickGap={24} axisLine={{ stroke: "var(--border)" }} tickLine={false} />
                <YAxis width={42} domain={[0, 100]} ticks={[0, 20, 40, 60, 80, 100]} tick={{ fill: "var(--text-muted)", fontSize: 10, fontFamily: "monospace" }} axisLine={{ stroke: "var(--border)" }} tickLine={false} tickFormatter={(v) => `${v}%`} />
                <Tooltip shared={false} content={<LiveHistoryTooltip />} cursor={{ stroke: "var(--accent-cyan)", strokeDasharray: "3 3" }} />
                <Legend wrapperStyle={{ fontSize: 11, fontFamily: "monospace" }} />
                {LIVE_TANKS.filter((tank) => selectedTanks.includes(tank.kind)).map((tank) => (
                  <Line
                    key={tank.kind}
                    type="linear"
                    dataKey={tank.kind}
                    stroke={tank.color}
                    strokeWidth={2}
                    dot={{ r: 3, fill: tank.color, strokeWidth: 0 }}
                    activeDot={{ r: 5, fill: tank.color, stroke: "var(--bg-card)", strokeWidth: 2 }}
                    name={`${tank.label} Water Level (%)`}
                    isAnimationActive={false}
                    connectNulls={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>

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
