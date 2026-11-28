import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { manifestRootFor } from "../lib/instances.mjs";
import { readSchedule, scheduleRootFor } from "../lib/schedule.mjs";

const cli = path.resolve("mcctl.mjs");

function run(root, systemctl, args, extraEnvironment = {}) {
  return spawnSync(process.execPath, [cli, "schedule", "demo", ...args], {
    encoding: "utf8",
    env: { ...process.env, MCCTL_ROOT: root, MCCTL_SYSTEMCTL_BIN: systemctl, ...extraEnvironment },
  });
}

test("configures, enables, disables, and clears a weekly schedule", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcctl-schedule-cli-"));
  const manifestRoot = manifestRootFor(root);
  const calls = path.join(root, "systemctl.calls");
  const timerState = path.join(root, "timer.state");
  const systemctl = path.join(root, "systemctl");
  try {
    await mkdir(path.join(root, "demo"));
    await mkdir(manifestRoot);
    await writeFile(path.join(root, "demo", "run"), "#!/bin/sh\n");
    await chmod(path.join(root, "demo", "run"), 0o755);
    await writeFile(path.join(root, "demo", "eula.txt"), "eula=true\n");
    await writeFile(path.join(manifestRoot, "demo.json"), `${JSON.stringify({ state: "adopted", eulaAccepted: true })}\n`);
    await writeFile(
      systemctl,
      `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$FAKE_SYSTEMCTL_CALLS"
if [ "$1" = is-enabled ]; then
  case "$2" in mcctl-schedule@*) cat "$FAKE_TIMER_STATE" 2>/dev/null || echo disabled;; *) echo enabled;; esac
elif [ "$1" = enable ] && [ "\${2:-}" = --now ]; then
  echo enabled > "$FAKE_TIMER_STATE"
elif [ "$1" = disable ] && [ "\${2:-}" = --now ]; then
  echo disabled > "$FAKE_TIMER_STATE"
fi
`,
    );
    await chmod(systemctl, 0o755);
    const environment = { FAKE_SYSTEMCTL_CALLS: calls, FAKE_TIMER_STATE: timerState };

    const configured = run(root, systemctl, ["--weekends"], environment);
    assert.equal(configured.status, 0, configured.stderr);
    assert.match(configured.stdout, /Enabled\s+yes/);
    assert.match(configured.stdout, /Window\s+Sat 00:00 → Mon 00:00/);
    const config = await readSchedule("demo", scheduleRootFor(root));
    assert.equal(config.restoreUnitEnabled, true);
    assert.deepEqual(config.windows, [{ start: "Sat 00:00", end: "Mon 00:00" }]);
    assert.equal((await stat(path.join(scheduleRootFor(root), "demo.json"))).mode & 0o777, 0o640);

    const configuredCalls = await readFile(calls, "utf8");
    assert.match(configuredCalls, /disable minecraft@demo\.service/);
    assert.match(configuredCalls, /enable --now mcctl-schedule@demo\.timer/);
    assert.match(configuredCalls, /start mcctl-schedule@demo\.service/);

    const shown = run(root, systemctl, [], environment);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, /Timezone\s+/);
    assert.match(shown.stdout, /Next\s+/);

    const disabled = run(root, systemctl, ["--disable"], environment);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.match(disabled.stdout, /Enabled\s+no/);
    const disabledCalls = await readFile(calls, "utf8");
    assert.match(disabledCalls, /disable --now mcctl-schedule@demo\.timer/);
    assert.match(disabledCalls, /enable minecraft@demo\.service/);

    const cleared = run(root, systemctl, ["--clear"], environment);
    assert.equal(cleared.status, 0, cleared.stderr);
    assert.match(cleared.stdout, /Window\s+not configured/);
    assert.equal(await readSchedule("demo", scheduleRootFor(root)), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});