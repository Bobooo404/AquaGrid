import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { getBuildingStatus, getMonitoredBuildings, initialBuildings, generateAlerts, generateLogs } from "../data/mockData";
import type { Building, BuildingStatus, Alert, LogEntry, Tank, TankThresholdUpdate } from "../data/mockData";
import {
  appendTankLevelSample,
  emptyLocalTankHistory,
  parseLocalTankHistory,
  type LocalTankHistory,
} from "../lib/liveTankHistory";
import { reportActionError } from "../lib/errorReporter";

function clamp(val: number, min: number, max: number) {
  return Math.min(max, Math.max(min, val));
}

function autoControl(building: Building): Building {
  const overhead = building.tanks.find((t) => t.type === "overhead");
  const ground = building.tanks.find((t) => t.type === "ground");
  if (!overhead || !ground) return building;

  const updated = { ...building };

  // Auto-start pump if overhead is low and ground has water
  const pumpToRun = building.pumps.find((pump) => !pump.manualOverride && pump.status === "running")
    ?? building.pumps.find((pump) => !pump.manualOverride && pump.status !== "fault");
  updated.pumps = building.pumps.map((pump) => {
    if (pump.manualOverride || pump.status === "fault") return pump;
    if (overhead.currentLevel < overhead.lowThreshold && ground.currentLevel > 10) {
      return { ...pump, status: pump.id === pumpToRun?.id ? "running" as const : "idle" as const };
    }
    if (overhead.currentLevel >= 95) {
      return { ...pump, status: "idle" as const };
    }
    return pump;
  });

  // Auto-open/close valves based on overhead level
  updated.valves = building.valves.map((valve) => {
    if (building.stateApiControlled && !valve.manualOverride && valve.status !== "stuck") return valve;
    if (
      building.refillMode !== undefined &&
      valve.name.replace(/\s+valve$/i, "").trim().toLowerCase() === "flushing"
    ) return valve;
    if (valve.manualOverride || valve.status === "stuck") return valve;
    if (valve.pipelineType === "clean") {
      if (overhead.currentLevel < 40 && valve.status !== "open") {
        const changedAt = new Date();
        return { ...valve, status: "open" as const, lastUpdated: changedAt, lastOpenedAt: changedAt };
      }
      if (overhead.currentLevel > 90 && valve.status !== "closed") {
        const changedAt = new Date();
        return { ...valve, status: "closed" as const, lastUpdated: changedAt, lastClosedAt: changedAt };
      }
    }
    return valve;
  });

  return updated;
}

const emptyBuildings: Building[] = [];
const stateApiUrl = import.meta.env.PROD
  ? "/.netlify/functions/api-proxy?endpoint=get-state"
  : "/api/get-state";
const stateApiRequestBody = {
  site_id: "MAJ101",
  building_id: "D",
  wing_id: "1",
} as const;
const liveHistoryStorageKey = "aquagrid.live-tank-levels.maj101-d-1.v1";
const remoteApiLocation = {
  site_id: "MAJ101",
  bldg_id: "D",
  wing_id: "1",
} as const;
const thresholdApiUrl = import.meta.env.PROD
  ? "/.netlify/functions/api-proxy?endpoint=remote-change-threshold"
  : "/api/remote-change-threshold";
const valveApiUrl = import.meta.env.PROD
  ? "/.netlify/functions/api-proxy?endpoint=remote-state-change"
  : "/api/remote-state-change";
const d1SourceBuildingId = initialBuildings[0]?.id;

function historyStorageError(action: string, error: unknown): string {
  const detail = error instanceof Error && error.message
    ? error.message
    : "Browser storage is unavailable.";
  return `Could not ${action} saved tank history: ${detail}`;
}

function loadLocalTankHistory(): { history: LocalTankHistory; error: string | null } {
  try {
    const serialized = window.localStorage.getItem(liveHistoryStorageKey);
    return {
      history: serialized ? parseLocalTankHistory(serialized) : emptyLocalTankHistory(),
      error: null,
    };
  } catch (error) {
    return {
      history: emptyLocalTankHistory(),
      error: historyStorageError("load", error),
    };
  }
}

type StateApiCategory = "flushing" | "domestic" | "drinking";
type StateApiValveStatus = "open" | "closed";

interface StateApiReading {
  waterLevel: number;
  valveStatus: StateApiValveStatus;
}

interface StateApiReadings {
  flushing: StateApiReading;
  domestic: StateApiReading;
  drinking: StateApiReading;
}

export interface StateRefreshFeedback {
  type: "success" | "error";
  message: string;
}

const stateApiCategories: StateApiCategory[] = ["flushing", "domestic", "drinking"];

function getStateCategory(name: string): StateApiCategory | null {
  const normalized = name.replace(/\s+valve$/i, "").trim().toLowerCase();
  return stateApiCategories.find((category) => category === normalized) ?? null;
}

function readStateCategory(payload: unknown, category: StateApiCategory): StateApiReading {
  if (typeof payload !== "object" || payload === null || !(category in payload)) {
    throw new Error(`API response is missing "${category}"`);
  }

  const value: unknown = Reflect.get(payload, category);
  if (typeof value !== "object" || value === null) {
    throw new Error(`API response "${category}" must be an object`);
  }

  const waterLevel: unknown = Reflect.get(value, "water_level");
  if (typeof waterLevel !== "number" || !Number.isFinite(waterLevel)) {
    throw new Error(`API response "${category}.water_level" must be a finite number`);
  }
  if (waterLevel < 0 || waterLevel > 100) {
    throw new Error(`API response "${category}.water_level" must be between 0 and 100`);
  }

  const rawValveStatus: unknown = Reflect.get(value, "valve_status");
  if (typeof rawValveStatus !== "string") {
    throw new Error(`API response "${category}.valve_status" must be a string`);
  }

  const normalizedStatus = rawValveStatus.trim().toUpperCase();
  const valveStatus: StateApiValveStatus | null =
    normalizedStatus === "OPEN"
      ? "open"
      : normalizedStatus === "CLOSE" || normalizedStatus === "CLOSED"
        ? "closed"
        : null;
  if (!valveStatus) {
    throw new Error(`API response "${category}.valve_status" must be OPEN or CLOSE`);
  }

  return { waterLevel, valveStatus };
}

async function fetchState(signal: AbortSignal): Promise<StateApiReadings> {
  const response = await fetch(stateApiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(stateApiRequestBody),
    signal,
  });
  if (!response.ok) {
    throw new Error(`Request failed with status ${response.status}`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(await response.text());
  } catch {
    throw new Error("Invalid JSON response from the server.");
  }
  return {
    flushing: readStateCategory(payload, "flushing"),
    domestic: readStateCategory(payload, "domestic"),
    drinking: readStateCategory(payload, "drinking"),
  };
}

type ValveState = "OPEN" | "CLOSE";

function readRemoteError(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const detail: unknown = Reflect.get(payload, "detail");
  if (typeof detail === "string" && detail.trim()) return detail;
  if (Array.isArray(detail)) {
    const messages = detail
      .map((item: unknown) => {
        if (typeof item !== "object" || item === null) return null;
        const location: unknown = Reflect.get(item, "loc");
        const message: unknown = Reflect.get(item, "msg");
        if (typeof message !== "string" || !message.trim()) return null;
        const field = Array.isArray(location)
          ? location.filter((part: unknown) => typeof part === "string" || typeof part === "number").join(".")
          : "";
        return field ? `${field}: ${message}` : message;
      })
      .filter((message): message is string => message !== null);
    if (messages.length > 0) return messages.join("; ");
  }
  const status: unknown = Reflect.get(payload, "status");
  if (typeof status !== "string" || !status.trim()) return null;
  if (status === "NOT-OK") {
    return "Field-node offline  No changes applied";
  }
  return `Server returned ${status}.`;
}

async function postRemoteAction(url: string, body: Record<string, unknown>, fallbackError: string): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  let payload: unknown = null;
  const text = await response.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(fallbackError);
    }
  }

  if (!response.ok) {
    throw new Error(readRemoteError(payload) ?? `Request failed with status ${response.status}.`);
  }
  if (typeof payload !== "object" || payload === null || Reflect.get(payload, "status") !== "OK") {
    throw new Error(readRemoteError(payload) ?? "Server did not confirm the change.");
  }
}

function describeApiError(error: unknown, fallback: string): string {
  if (!navigator.onLine) {
    return "Internet connection unavailable. Please reconnect and try again.";
  }
  if (error instanceof TypeError) {
    return "Could not reach the server. Check your connection and try again.";
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

function httpStatusFromError(error: unknown): number | null {
  if (!(error instanceof Error)) return null;
  const match = error.message.match(/\bstatus (\d{3})\b/i);
  return match ? Number(match[1]) : null;
}

export function useSimulation(selectedSite: string | null) {
  const [buildings, setBuildings] = useState<Building[]>(initialBuildings);
  const [alerts, setAlerts] = useState<Alert[]>(() => generateAlerts(initialBuildings));
  const [buildingStatusAlerts, setBuildingStatusAlerts] = useState<Alert[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [toasts, setToasts] = useState<{ id: string; message: string; type: "success" | "warning" | "error" }[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [selectedBuildingId, setSelectedBuildingId] = useState<string | null>(null);
  const [isRefreshingState, setIsRefreshingState] = useState(false);
  const [stateRefreshFeedback, setStateRefreshFeedback] = useState<StateRefreshFeedback | null>(null);
  const [lastStateUpdatedAt, setLastStateUpdatedAt] = useState<Date | null>(null);
  const [tankHistoryState, setTankHistoryState] = useState(loadLocalTankHistory);
  const tankHistoryRef = useRef(tankHistoryState.history);
  const [isSavingThresholds, setIsSavingThresholds] = useState(false);
  const [thresholdFeedback, setThresholdFeedback] = useState<StateRefreshFeedback | null>(null);
  const [isChangingValve, setIsChangingValve] = useState(false);
  const [valveFeedback, setValveFeedback] = useState<StateRefreshFeedback | null>(null);
  const stateRequestRef = useRef<AbortController | null>(null);
  const stateRefreshInProgressRef = useRef(false);
  const thresholdSaveInProgressRef = useRef(false);
  const valveChangeInProgressRef = useRef(false);
  const isMountedRef = useRef(true);
  const monitoredBuildings = useMemo(
    () => (selectedSite ? getMonitoredBuildings(buildings) : emptyBuildings),
    [buildings, selectedSite],
  );
  const previousBuildingStatuses = useRef(new Map<string, BuildingStatus>());

  useEffect(() => {
    // Simulate WebSocket connection
    const connectTimeout = setTimeout(() => setWsConnected(true), 1500);
    return () => clearTimeout(connectTimeout);
  }, []);

  useEffect(() => {
    setLogs(generateLogs(initialBuildings));
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      stateRequestRef.current?.abort();
    };
  }, []);

  const refreshState = useCallback(async () => {
    if (stateRefreshInProgressRef.current) return;

    stateRefreshInProgressRef.current = true;
    setIsRefreshingState(true);
    setStateRefreshFeedback(null);

    const controller = new AbortController();
    stateRequestRef.current = controller;

    try {
      const readings = await fetchState(controller.signal);
      if (!isMountedRef.current) return;

      const changedAt = new Date();
      const nextTankHistory = appendTankLevelSample(tankHistoryRef.current, {
        timestamp: changedAt.getTime(),
        levels: {
          flushing: readings.flushing.waterLevel,
          domestic: readings.domestic.waterLevel,
          drinking: readings.drinking.waterLevel,
        },
        valveStatus: {
          flushing: readings.flushing.valveStatus.toUpperCase(),
          domestic: readings.domestic.valveStatus.toUpperCase(),
          drinking: readings.drinking.valveStatus.toUpperCase(),
        },
      });
      if (nextTankHistory !== tankHistoryRef.current) {
        tankHistoryRef.current = nextTankHistory;
        try {
          window.localStorage.setItem(liveHistoryStorageKey, JSON.stringify(nextTankHistory));
          setTankHistoryState({ history: nextTankHistory, error: null });
        } catch (error) {
          setTankHistoryState({
            history: nextTankHistory,
            error: historyStorageError("save", error),
          });
        }
      }

      setBuildings((previous) =>
        previous.map((building) => {
          if (building.id !== d1SourceBuildingId) return building;

          const flushingStatus = readings.flushing.valveStatus;
          return {
            ...building,
            stateApiControlled: true,
            refillMode: flushingStatus === "open" ? 1 : 0,
            lastUpdated: changedAt,
            tanks: building.tanks.map((tank) => {
              const category = getStateCategory(tank.name);
              const reading = category ? readings[category] : null;
              return reading ? { ...tank, currentLevel: reading.waterLevel } : tank;
            }),
            valves: building.valves.map((valve) => {
              const category = getStateCategory(valve.name);
              const reading = category ? readings[category] : null;
              if (!reading || valve.status === reading.valveStatus) return valve;
              return {
                ...valve,
                status: reading.valveStatus,
                lastUpdated: changedAt,
                ...(reading.valveStatus === "open"
                  ? { lastOpenedAt: changedAt }
                  : { lastClosedAt: changedAt }),
              };
            }),
          };
        }),
      );
      setLastStateUpdatedAt(changedAt);
      setStateRefreshFeedback({ type: "success", message: "Refresh successful" });
    } catch (error) {
      if (!isMountedRef.current || (error instanceof DOMException && error.name === "AbortError")) return;
      console.error("Failed to refresh water state:", error);
      reportActionError({
        eventType: "device_communication",
        severity: "high",
        page: "dashboard",
        action: "Refresh water state",
        message: describeApiError(error, "Unable to refresh water levels and valve statuses."),
        endpoint: stateApiUrl,
        httpStatus: httpStatusFromError(error),
        details: { backendError: error instanceof Error ? error.message : String(error) },
      });
      setStateRefreshFeedback({
        type: "error",
        message: describeApiError(error, "Unable to refresh water levels and valve statuses."),
      });
    } finally {
      stateRequestRef.current = null;
      stateRefreshInProgressRef.current = false;
      if (isMountedRef.current) setIsRefreshingState(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedSite) return;
    void refreshState();
    const id = setInterval(() => {
      void refreshState();
    }, 30000);
    return () => clearInterval(id);
  }, [selectedSite, refreshState]);

  useEffect(() => {
    if (monitoredBuildings.length === 0) {
      setBuildingStatusAlerts([]);
      return;
    }

    const currentStatuses = new Map<string, BuildingStatus>();
    const statusLogs: LogEntry[] = [];
    monitoredBuildings.forEach((building) => {
      const status = getBuildingStatus(building);
      const previousStatus = previousBuildingStatuses.current.get(building.id);
      currentStatuses.set(building.id, status);

      if (previousStatus !== status) {
        statusLogs.push({
          id: `log-${building.id}-status-${Date.now()}-${status}`,
          buildingId: building.id,
          buildingName: building.name,
          type: "system",
          event: previousStatus
            ? `Building status changed to ${status.toUpperCase()}`
            : `Building status reported: ${status.toUpperCase()}`,
          details: previousStatus
            ? `Status changed from ${previousStatus.toUpperCase()} to ${status.toUpperCase()}`
            : `Current building status is ${status.toUpperCase()}`,
          timestamp: new Date(),
        });
      }
    });

    previousBuildingStatuses.current = currentStatuses;
    if (statusLogs.length > 0) {
      setLogs((previous) => [...statusLogs, ...previous].slice(0, 100));
    }

    setBuildingStatusAlerts((previousAlerts) =>
      monitoredBuildings.flatMap((building) => {
        const status = currentStatuses.get(building.id);
        if (!status || status === "normal") return [];

        const existingAlert = previousAlerts.find((alert) => alert.buildingId === building.id);
        const sameStatus = existingAlert?.type === `Building Status · ${status.toUpperCase()}`;
        return [{
          id: `building-status-${building.id}`,
          buildingId: building.id,
          buildingName: building.name,
          severity: status === "critical" ? "critical" : "warning",
          type: `Building Status · ${status.toUpperCase()}`,
          message: `${building.name} requires attention: building status is ${status}.`,
          timestamp: sameStatus && existingAlert ? existingAlert.timestamp : new Date(),
          acknowledged: sameStatus && existingAlert ? existingAlert.acknowledged : false,
        }];
      }),
    );
  }, [monitoredBuildings]);

  useEffect(() => {
    const interval = setInterval(() => {
      setBuildings((prev) => {
        const updated = prev.map((building) => {
          const running = building.pumps.filter((p) => p.status === "running").length;
          const newTanks = building.tanks.map((tank): Tank => {
            let delta = 0;
            if (tank.type === "ground") {
              // Ground tank slowly loses water (usage), gains from supply
              delta = (Math.random() - 0.52) * 1.2;
              if (running > 0) delta -= 0.3 * running; // pump takes water from ground
            } else {
              // Overhead tank gains water from pumps, loses to usage
              delta = running > 0 ? (Math.random() * 0.8 + 0.2) : (Math.random() - 0.7) * 0.6;
            }
            return {
              ...tank,
              currentLevel: building.stateApiControlled
                ? tank.currentLevel
                : tank.name.toLowerCase() === "flushing"
                  ? tank.currentLevel
                  : clamp(tank.currentLevel + delta, 0, 100),
            };
          });

          const updatedBuilding: Building = {
            ...building,
            tanks: newTanks,
            lastUpdated: new Date(),
          };

          return autoControl(updatedBuilding);
        });

        return updated;
      });
    }, 2000);

    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    let phase = 2;
    const interval = setInterval(() => {
      phase = (phase + 1) % 3;
      setBuildings((previous) =>
        previous.map((building) => ({
          ...building,
          tanks: building.tanks.map((tank) => {
            if (
              (building.stateApiControlled || building.refillMode !== undefined) &&
              tank.name.trim().toLowerCase() === "flushing"
            ) return tank;
            if (tank.name.toLowerCase() !== "flushing") return tank;
            const currentLevel =
              phase === 0 ? 0 : phase === 1 ? tank.lowThreshold : 100;
            return { ...tank, currentLevel };
          }),
        })),
      );
    }, 10000);

    return () => clearInterval(interval);
  }, []);

  const addToast = useCallback((message: string, type: "success" | "warning" | "error") => {
    const id = Math.random().toString(36).slice(2);
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 5000);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const acknowledgeAlert = useCallback((alertId: string) => {
    setAlerts((prev) => prev.map((a) => (a.id === alertId ? { ...a, acknowledged: true } : a)));
    setBuildingStatusAlerts((prev) => prev.map((a) => (a.id === alertId ? { ...a, acknowledged: true } : a)));
    // addToast("Alert acknowledged", "success");
  }, [addToast]);

  const togglePump = useCallback((buildingId: string, pumpId: string) => {
    setBuildings((prev) =>
      prev.map((b) =>
        b.id !== buildingId
          ? b
          : {
              ...b,
              pumps: b.pumps.map((p) =>
                p.id !== pumpId
                  ? p
                  : {
                      ...p,
                      manualOverride: true,
                      status: p.status === "running" ? "idle" : "running",
                    }
              ),
            }
      )
    );
    // addToast("Pump override applied", "success");
  }, [addToast]);

  const toggleValve = useCallback(async (buildingId: string, valveId: string, status: "open" | "closed") => {
    if (valveChangeInProgressRef.current) return;
    valveChangeInProgressRef.current = true;
    setIsChangingValve(true);
    setValveFeedback(null);

    const isLiveBuilding = buildingId === d1SourceBuildingId;
    try {
      if (isLiveBuilding) {
        const valve = initialBuildings
          .find((building) => building.id === buildingId)
          ?.valves.find((item) => item.id === valveId);
        const tankType = valve ? getStateCategory(valve.name) : null;
        if (!tankType) throw new Error("Unable to determine the valve's tank type.");

        const valveState: ValveState = status === "open" ? "OPEN" : "CLOSE";
        await postRemoteAction(
          valveApiUrl,
          { ...remoteApiLocation, tank_type: tankType, valve_state_intended: valveState },
          "Unable to change valve state.",
        );
      }

      const changedAt = new Date();
      setBuildings((prev) =>
        prev.map((b) =>
          b.id !== buildingId
            ? b
            : {
                ...b,
                valves: b.valves.map((v) =>
                  v.id !== valveId
                    ? v
                    : {
                        ...v,
                        manualOverride: true,
                        status,
                        lastUpdated: changedAt,
                        ...(status === "open"
                          ? { lastOpenedAt: changedAt }
                          : { lastClosedAt: changedAt }),
                      }
                ),
              }
        )
      );
      setValveFeedback({
        type: "success",
        message: isLiveBuilding ? "Valve command sent successfully" : "Valve updated locally",
      });
    } catch (error) {
      if (!isMountedRef.current) return;
      console.error("Failed to change valve state:", error);
      reportActionError({
        severity: "high",
        page: "buildings",
        action: "Change valve state",
        message: describeApiError(error, "Unable to change valve state."),
        endpoint: isLiveBuilding ? valveApiUrl : null,
        httpStatus: httpStatusFromError(error),
        details: { buildingId, valveId, backendError: error instanceof Error ? error.message : String(error) },
      });
      setValveFeedback({
        type: "error",
        message: describeApiError(error, "Unable to change valve state."),
      });
    } finally {
      valveChangeInProgressRef.current = false;
      if (isMountedRef.current) setIsChangingValve(false);
    }
  }, []);

  const updateThresholds = useCallback(async (buildingId: string, updates: TankThresholdUpdate[]) => {
    if (thresholdSaveInProgressRef.current) return;
    thresholdSaveInProgressRef.current = true;
    setIsSavingThresholds(true);
    setThresholdFeedback(null);

    const isLiveBuilding = buildingId === d1SourceBuildingId;
    try {
      if (isLiveBuilding) {
        for (const update of updates) {
          const tank = initialBuildings
            .find((building) => building.id === buildingId)
            ?.tanks.find((item) => item.id === update.tankId);
          const tankType = tank ? getStateCategory(tank.name) : null;
          if (!tankType) throw new Error("Unable to determine the tank type for a threshold update.");
          if (!Number.isInteger(update.low) || update.low < 0 || update.low > 50) {
            throw new Error("Low threshold must be an integer between 0 and 50.");
          }
          if (!Number.isInteger(update.high) || update.high < 50 || update.high > 100) {
            throw new Error("High threshold must be an integer between 50 and 100.");
          }
          await postRemoteAction(
            thresholdApiUrl,
            {
              ...remoteApiLocation,
              tank_type: tankType,
              low_thres: update.low,
              high_thres: update.high,
            },
            "Unable to update thresholds.",
          );
        }
      }

      setBuildings((prev) =>
        prev.map((building) => {
          if (building.id !== buildingId) return building;
          return {
            ...building,
            tanks: building.tanks.map((tank) => {
              const update = updates.find((item) => item.tankId === tank.id);
              return update
                  ? {
                      ...tank,
                      lowThreshold: update.low,
                      highThreshold: update.high,
                    }

                : tank;
            }),
          };
        }),
      );
      setThresholdFeedback({
        type: "success",
        message: isLiveBuilding ? "Thresholds sent successfully" : "Thresholds updated locally",
      });
    } catch (error) {
      if (!isMountedRef.current) return;
      console.error("Failed to update thresholds:", error);
      reportActionError({
        severity: "high",
        page: "buildings",
        action: "Update tank thresholds",
        message: describeApiError(error, "Unable to update thresholds."),
        endpoint: isLiveBuilding ? thresholdApiUrl : null,
        httpStatus: httpStatusFromError(error),
        details: { buildingId, backendError: error instanceof Error ? error.message : String(error) },
      });
      setThresholdFeedback({
        type: "error",
        message: describeApiError(error, "Unable to update thresholds."),
      });
    } finally {
      thresholdSaveInProgressRef.current = false;
      if (isMountedRef.current) setIsSavingThresholds(false);
    }
  }, []);

  return {
    buildings,
    alerts: [...alerts, ...buildingStatusAlerts],
    logs,
    toasts,
    wsConnected,
    isRefreshingState,
    stateRefreshFeedback,
    lastStateUpdatedAt,
    liveTankHistory: tankHistoryState.history,
    tankHistoryStorageError: tankHistoryState.error,
    refreshState,
    isSavingThresholds,
    thresholdFeedback,
    isChangingValve,
    valveFeedback,
    selectedBuildingId,
    setSelectedBuildingId,
    dismissToast,
    acknowledgeAlert,
    togglePump,
    toggleValve,
    updateThresholds,
    addToast,
  };
}
