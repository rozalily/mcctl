#!/usr/bin/env node
import { execFile } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { manifestRootFor, readManifest, validateInstanceName } from "./lib/instances.mjs";
import { readSchedule, scheduleRootFor, scheduleWantsRunning } from "./lib/schedule.mjs";

const execFileAsync = promisify(execFile);

async function serviceIsActive(unit, runCommand) {
  try {
    await runCommand("/usr/bin/systemctl", ["is-active", "--quiet", unit], { maxBuffer: 64 * 1024 });
    return true;
  } catch (error) {
    if (error.code === 3) return false;
    throw error;
  }
}

export async function reconcileSchedule({
  name,
  root = "/srv/minecraft",
  manifestRoot = manifestRootFor(root),
  scheduleRoot = scheduleRootFor(root),
  now = new Date(),
  runCommand = execFileAsync,
}) {
  validateInstanceName(name);
  await readManifest(path.join(root, name), manifestRoot);
  const config = await readSchedule(name, scheduleRoot);
  if (!config) throw new Error(`No schedule configured for ${name}.`);
  const unit = `minecraft@${name}.service`;
  const active = await serviceIsActive(unit, runCommand);
  const wanted = scheduleWantsRunning(config, now);
  let action = "none";
  if (wanted && !active) action = "start";
  if (!wanted && active) action = "stop";
  if (action !== "none") await runCommand("/usr/bin/systemctl", [action, unit], { maxBuffer: 1024 * 1024 });
  return { name, unit, active, wanted, action };
}

async function main() {
  const name = validateInstanceName(process.argv[2] || "");
  const result = await reconcileSchedule({
    name,
    root: process.env.MCCTL_ROOT || "/srv/minecraft",
    manifestRoot: process.env.MCCTL_MANIFEST_ROOT || undefined,
    scheduleRoot: process.env.MCCTL_SCHEDULE_ROOT || undefined,
  });
  console.log(`${result.name}: wanted=${result.wanted ? "running" : "stopped"} active=${result.active ? "yes" : "no"} action=${result.action}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`mcctl-schedule: ${error.message}`);
    process.exitCode = 1;
  });
}