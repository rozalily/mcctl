import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { reconcileSchedule } from "../schedule-reconcile.mjs";
import {
  WEEKENDS_WINDOW,
  clearSchedule,
  normalizeWindows,
  nextScheduleTransition,
  parseWeeklyWindow,
  readSchedule,
  scheduleWantsRunning,
  writeSchedule,
} from "../lib/schedule.mjs";

test("parses and normalizes weekly schedule windows", () => {
  assert.deepEqual(parseWeeklyWindow("sat 0:00 - MON 00:00"), {
    start: "Sat 00:00",
    end: "Mon 00:00",
    startMinute: 8_640,
    endMinute: 1_440,
  });
  assert.deepEqual(
    normalizeWindows(["Wed 10:00-Wed 12:00", WEEKENDS_WINDOW, WEEKENDS_WINDOW]).map(({ start, end }) => ({ start, end })),
    [
      { start: "Wed 10:00", end: "Wed 12:00" },
      { start: "Sat 00:00", end: "Mon 00:00" },
    ],
  );
  assert.throws(() => parseWeeklyWindow("Saturday-Monday"), /Expected/);
  assert.throws(() => parseWeeklyWindow("Sat 25:00-Mon 00:00"), /Invalid time/);
  assert.throws(() => parseWeeklyWindow("Sat 00:00-Sat 00:00"), /must differ/);
});

test("evaluates normal and week-wrapping windows in host-local time", () => {
  const weekend = { windows: [{ start: "Sat 00:00", end: "Mon 00:00" }] };
  assert.equal(scheduleWantsRunning(weekend, new Date(2026, 10, 28, 0, 0)), true);
  assert.equal(scheduleWantsRunning(weekend, new Date(2026, 10, 29, 23, 59)), true);
  assert.equal(scheduleWantsRunning(weekend, new Date(2026, 10, 30, 0, 0)), false);
  assert.equal(scheduleWantsRunning(weekend, new Date(2026, 10, 27, 23, 59)), false);
  const lunch = { windows: [{ start: "Wed 10:00", end: "Wed 12:00" }] };
  assert.equal(scheduleWantsRunning(lunch, new Date(2026, 11, 2, 11, 0)), true);
  assert.equal(scheduleWantsRunning(lunch, new Date(2026, 11, 2, 12, 0)), false);
  assert.equal(nextScheduleTransition(weekend, new Date(2026, 10, 28, 12, 0))?.getTime(), new Date(2026, 10, 30, 0, 0).getTime());
  assert.equal(nextScheduleTransition(weekend, new Date(2026, 10, 30, 12, 0))?.getTime(), new Date(2026, 11, 5, 0, 0).getTime());
});

test("atomically writes, reads, and clears trusted schedule config", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcctl-schedule-"));
  try {
    const config = await writeSchedule({
      name: "weekend-server",
      windows: [{ start: "Sat 00:00", end: "Mon 00:00" }],
      restoreUnitEnabled: true,
      scheduleRoot: root,
    });
    assert.deepEqual(await readSchedule("weekend-server", root), config);
    assert.equal((await stat(path.join(root, "weekend-server.json"))).mode & 0o777, 0o640);
    assert.deepEqual((await readdir(root)).filter((name) => name.endsWith(".tmp")), []);
    await clearSchedule("weekend-server", root);
    assert.equal(await readSchedule("weekend-server", root), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reconciles only when service state differs from the schedule", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcctl-schedule-reconcile-"));
  const manifestRoot = path.join(root, ".mcctl-manifests");
  const scheduleRoot = path.join(root, ".mcctl-schedules");
  try {
    await mkdir(path.join(root, "demo"));
    await mkdir(manifestRoot);
    await writeFile(path.join(manifestRoot, "demo.json"), `${JSON.stringify({ version: 1, name: "demo" })}\n`);
    await writeSchedule({
      name: "demo",
      windows: [{ start: "Sat 00:00", end: "Mon 00:00" }],
      restoreUnitEnabled: false,
      scheduleRoot,
    });
    const calls = [];
    const inactive = async (command, args) => {
      calls.push([command, args]);
      if (args[0] === "is-active") throw Object.assign(new Error("inactive"), { code: 3 });
      return { stdout: "" };
    };
    const started = await reconcileSchedule({
      name: "demo",
      root,
      manifestRoot,
      scheduleRoot,
      now: new Date(2026, 10, 28, 12, 0),
      runCommand: inactive,
    });
    assert.equal(started.action, "start");
    assert.deepEqual(calls.at(-1), ["/usr/bin/systemctl", ["start", "minecraft@demo.service"]]);

    calls.length = 0;
    const active = async (command, args) => {
      calls.push([command, args]);
      return { stdout: "" };
    };
    const unchanged = await reconcileSchedule({
      name: "demo",
      root,
      manifestRoot,
      scheduleRoot,
      now: new Date(2026, 10, 28, 12, 0),
      runCommand: active,
    });
    assert.equal(unchanged.action, "none");
    assert.equal(calls.length, 1);

    calls.length = 0;
    const stopped = await reconcileSchedule({
      name: "demo",
      root,
      manifestRoot,
      scheduleRoot,
      now: new Date(2026, 10, 30, 12, 0),
      runCommand: active,
    });
    assert.equal(stopped.action, "stop");
    assert.deepEqual(calls.at(-1), ["/usr/bin/systemctl", ["stop", "minecraft@demo.service"]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ships hardened generic schedule units", async () => {
  const service = await import("node:fs/promises").then(({ readFile }) => readFile(new URL("../mcctl-schedule@.service", import.meta.url), "utf8"));
  const timer = await import("node:fs/promises").then(({ readFile }) => readFile(new URL("../mcctl-schedule@.timer", import.meta.url), "utf8"));
  const minecraftService = await import("node:fs/promises").then(({ readFile }) => readFile(new URL("../minecraft@.service", import.meta.url), "utf8"));
  const installer = await import("node:fs/promises").then(({ readFile }) => readFile(new URL("../install.sh", import.meta.url), "utf8"));
  assert.match(service, /Type=oneshot/);
  assert.match(service, /NoNewPrivileges=true/);
  assert.match(service, /ProtectSystem=strict/);
  assert.match(timer, /OnBootSec=30s/);
  assert.match(timer, /OnUnitInactiveSec=1min/);
  assert.match(minecraftService, /SuccessExitStatus=143/);
  for (const component of ["lib/schedule.mjs", "schedule-reconcile.mjs", "mcctl-schedule@.service", "mcctl-schedule@.timer", "/etc/mcctl/schedules"]) {
    assert.match(installer, new RegExp(component.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});