import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { validateInstanceName } from "./instances.mjs";

const DEFAULT_INSTANCE_ROOT = "/srv/minecraft";
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_INDEX = new Map(DAYS.map((day, index) => [day.toLowerCase(), index]));
export const DEFAULT_SCHEDULE_ROOT = "/etc/mcctl/schedules";
export const WEEKENDS_WINDOW = "Sat 00:00-Mon 00:00";

export function scheduleRootFor(instanceRoot) {
  return path.resolve(instanceRoot) === DEFAULT_INSTANCE_ROOT ? DEFAULT_SCHEDULE_ROOT : path.join(instanceRoot, ".mcctl-schedules");
}

export function schedulePath(name, scheduleRoot = DEFAULT_SCHEDULE_ROOT) {
  validateInstanceName(name);
  return path.join(scheduleRoot, `${name}.json`);
}

function parseEndpoint(day, hours, minutes) {
  const dayIndex = DAY_INDEX.get(day.toLowerCase());
  if (dayIndex === undefined) throw new Error(`Unknown weekday: ${day}`);
  const hour = Number.parseInt(hours, 10);
  const minute = Number.parseInt(minutes, 10);
  if (hour > 23 || minute > 59) throw new Error(`Invalid time: ${hours}:${minutes}`);
  return {
    day: DAYS[dayIndex],
    time: `${hours.padStart(2, "0")}:${minutes.padStart(2, "0")}`,
    minuteOfWeek: dayIndex * 1_440 + hour * 60 + minute,
  };
}

export function parseWeeklyWindow(value) {
  const match = /^([A-Za-z]{3})\s+(\d{1,2}):(\d{2})\s*-\s*([A-Za-z]{3})\s+(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) throw new Error(`Invalid schedule window "${value}". Expected: Sat 00:00-Mon 00:00`);
  const start = parseEndpoint(match[1], match[2], match[3]);
  const end = parseEndpoint(match[4], match[5], match[6]);
  if (start.minuteOfWeek === end.minuteOfWeek) throw new Error("Schedule window start and end must differ.");
  return {
    start: `${start.day} ${start.time}`,
    end: `${end.day} ${end.time}`,
    startMinute: start.minuteOfWeek,
    endMinute: end.minuteOfWeek,
  };
}

export function normalizeWindows(values) {
  const windows = values.map(parseWeeklyWindow);
  const unique = new Map(windows.map((window) => [`${window.start}-${window.end}`, window]));
  return [...unique.values()].sort((left, right) => left.startMinute - right.startMinute || left.endMinute - right.endMinute);
}

export function scheduleWantsRunning(config, now = new Date()) {
  const minuteOfWeek = now.getDay() * 1_440 + now.getHours() * 60 + now.getMinutes();
  return config.windows.some((window) => {
    const parsed = parseWeeklyWindow(`${window.start}-${window.end}`);
    if (parsed.startMinute < parsed.endMinute) return minuteOfWeek >= parsed.startMinute && minuteOfWeek < parsed.endMinute;
    return minuteOfWeek >= parsed.startMinute || minuteOfWeek < parsed.endMinute;
  });
}

export function nextScheduleTransition(config, now = new Date()) {
  const wanted = scheduleWantsRunning(config, now);
  const candidate = new Date(now);
  candidate.setSeconds(0, 0);
  for (let minute = 1; minute <= 10_080; minute += 1) {
    candidate.setMinutes(candidate.getMinutes() + 1);
    if (scheduleWantsRunning(config, candidate) !== wanted) return new Date(candidate);
  }
  return null;
}

export function validateScheduleConfig(config) {
  validateInstanceName(config.instance);
  if (config.version !== 1) throw new Error(`Unsupported schedule version: ${config.version}`);
  if (config.timezone !== "local") throw new Error("Only the host-local timezone is supported.");
  if (!Array.isArray(config.windows) || config.windows.length === 0) throw new Error("At least one schedule window is required.");
  const windows = normalizeWindows(config.windows.map((window) => `${window.start}-${window.end}`)).map(({ start, end }) => ({ start, end }));
  if (typeof config.restoreUnitEnabled !== "boolean") throw new Error("Schedule restoreUnitEnabled must be boolean.");
  return { version: 1, instance: config.instance, timezone: "local", windows, restoreUnitEnabled: config.restoreUnitEnabled };
}

export async function readSchedule(name, scheduleRoot = DEFAULT_SCHEDULE_ROOT) {
  const filename = schedulePath(name, scheduleRoot);
  try {
    return validateScheduleConfig(JSON.parse(await fs.readFile(filename, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function writeSchedule({ name, windows, restoreUnitEnabled, scheduleRoot = DEFAULT_SCHEDULE_ROOT }) {
  const config = validateScheduleConfig({ version: 1, instance: name, timezone: "local", windows, restoreUnitEnabled });
  await fs.mkdir(scheduleRoot, { recursive: true, mode: 0o750 });
  const filename = schedulePath(name, scheduleRoot);
  const temporary = path.join(scheduleRoot, `.${name}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fs.open(temporary, "wx", 0o640);
    await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temporary, filename);
  } finally {
    await handle?.close().catch(() => undefined);
    await fs.rm(temporary, { force: true });
  }
  return config;
}

export async function clearSchedule(name, scheduleRoot = DEFAULT_SCHEDULE_ROOT) {
  await fs.rm(schedulePath(name, scheduleRoot), { force: true });
}