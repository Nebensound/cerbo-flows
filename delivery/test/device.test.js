"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const test = require("node:test");
const timers = require("node:timers");
const url = require("node:url");
const zlib = require("node:zlib");

const { createDevice, readSettings, readConfig } = require("../src/device.js");
const { nameDeploy } = require("../src/core.js");
const h = require("./helpers.js");

const REPOSITORY = "example/installation";
const modules = {
  http,
  https,
  fs,
  path,
  zlib,
  crypto,
  child_process: childProcess,
  url,
  timers,
};
const watchdogSource = fs.readFileSync(
  path.join(__dirname, "..", "src", "watchdog.js"),
  "utf8",
);

// A device with its stand-ins: a GitHub with releases of the unit "cerbo", an
// Admin API that runs the flows `before`, and a state folder of its own.
async function rig(t, overrides = {}) {
  const key = h.keyPair();
  const github = await h.fakeGithub(REPOSITORY);
  const before = h.flows("Before");
  const admin = await h.fakeAdmin(before, overrides.modules || []);
  const stateDir = path.join(h.tempDir(), "delivery");
  fs.mkdirSync(stateDir);
  let clock = Date.now();
  const settings = {
    repository: REPOSITORY,
    unit: "cerbo",
    channel: "stable",
    mode: "apply",
    publicKeys: key.publicKey,
    token: "secret-token",
    apiUrl: github.server.url,
    adminUrl: admin.server.url,
    adminToken: "",
    adminInsecure: true,
    userDir: path.dirname(stateDir),
    stateDir,
    nodeBinary: process.execPath,
    intervalMinutes: 60,
    confirmSeconds: 0.5,
    rollbackSeconds: 1,
    settleSeconds: 60,
    requestSeconds: 300,
    adminRequestSeconds: 60,
    holdUrl: "",
    holdField: "running",
    values: {},
    now: () => clock,
    ...overrides.settings,
  };
  const watchdogs = [];
  const spawn = (...args) => {
    const child = childProcess.spawn(...args);
    watchdogs.push(child);
    if (overrides.onSpawn) overrides.onSpawn();
    return child;
  };
  const created = createDevice(
    { ...modules, child_process: { spawn } },
    settings,
    { watchdogSource },
  );
  // The instance that runs: each deploy the Admin API starts brings a new one.
  const instance = { startedAt: 0, deployId: "" };
  admin.state.start = (flows) => {
    const own = flows.find((node) => node.id === "inst1") || {};
    const entry = (own.env || []).find(({ name }) => name === "DEPLOY_ID");
    instance.startedAt = clock;
    instance.deployId = entry ? entry.value : "";
  };
  const device = {
    ...created,
    check: ({ startedAt, ...options }) =>
      created.check({
        ...options,
        ...instance,
        startedAt: Math.max(startedAt, instance.startedAt),
      }),
  };
  t.after(() => {
    for (const child of watchdogs) child.kill("SIGKILL");
    github.server.close();
    admin.server.close();
  });
  // The flows the device runs are the ones it was delivered last.
  const enrol = (nodes = before) =>
    fs.writeFileSync(
      path.join(stateDir, "delivered-flows.json"),
      JSON.stringify(nodes),
    );
  if (overrides.enrolled !== false) enrol();
  const publish = (version, options = {}) => {
    const tag = `cerbo-v${version}`;
    const archive = h.pack({ version, ...options.pack });
    const signature =
      options.signature || h.sign(archive, (options.key || key).privateKey);
    github.state.releases.push({
      tag,
      prerelease: options.prerelease,
      assets: {
        [`cerbo-${version}.tar.gz`]: archive,
        [`cerbo-${version}.tar.gz.sig`]: signature,
      },
    });
  };
  const state = () =>
    JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const tick = (ms) => {
    clock += ms;
  };
  return {
    device,
    settings,
    github,
    admin,
    before,
    stateDir,
    publish,
    state,
    tick,
    key,
  };
}

test("in mode check a verified release is reported and not applied", async (t) => {
  const r = await rig(t, { settings: { mode: "check" } });
  r.publish("1.0.0");
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "available");
  assert.equal(outcome.version, "1.0.0");
  assert.equal(r.admin.state.deploys.length, 0);
  assert.equal(r.github.seen[0].headers.authorization, "Bearer secret-token");
  assert.equal(r.state().lastResult.result, "available");
});

test("nothing newer means up to date, and the interval is kept", async (t) => {
  const r = await rig(t);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "up-to-date");
  assert.equal(await r.device.check({ startedAt: 0 }), null);
  assert.equal(
    (await r.device.check({ force: true, startedAt: 0 })).result,
    "up-to-date",
  );
  r.tick(61 * 60 * 1000);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "up-to-date");
  assert.equal(r.github.seen.length, 3);
});

test("a package with a wrong signature is refused and never applied", async (t) => {
  const r = await rig(t);
  r.publish("1.0.0", { key: h.keyPair() });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "refused");
  assert.match(outcome.message, /signature/);
  assert.equal(r.admin.state.deploys.length, 0);
  assert.ok(r.state().refused["1.0.0"]);
  // The refused version is not fetched again.
  const again = await r.device.check({ force: true, startedAt: 0 });
  assert.equal(again.result, "up-to-date");
});

test("a signed package whose content is wrong is refused", async (t) => {
  const r = await rig(t);
  r.publish("1.0.0", {
    pack: { nodes: h.flows().filter((n) => n.id !== "inst1") },
  });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "refused");
  assert.match(outcome.message, /delivery subflow/);
  assert.equal(r.admin.state.deploys.length, 0);
});

test("a release without its assets, or a failed download, is tried again later", async (t) => {
  const r = await rig(t);
  r.github.state.releases.push({ tag: "cerbo-v1.0.0", assets: {} });
  const missing = await r.device.check({ startedAt: 0 });
  assert.equal(missing.result, "error");
  assert.match(missing.message, /lacks/);
  r.github.state.releases = [];
  r.publish("1.0.0");
  r.github.state.failAssets = true;
  const failed = await r.device.check({ force: true, startedAt: 0 });
  assert.equal(failed.result, "error");
  assert.match(failed.message, /502/);
  assert.deepEqual(r.state().refused, {});
});

test("missing modules block a release without refusing it", async (t) => {
  const r = await rig(t, { modules: [["node-red-contrib-modbus", "5.45.2"]] });
  r.publish("1.0.0", {
    pack: {
      modules: {
        "node-red-contrib-modbus": "5.45.2",
        "node-red-contrib-s2": "0.9.6",
      },
    },
  });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "blocked");
  assert.match(outcome.message, /node-red-contrib-s2/);
  assert.deepEqual(r.state().refused, {});
  assert.equal(r.admin.state.deploys.length, 0);
});

test("a deploy the new flows confirm becomes the running version", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 2 } });
  const real = Date.now();
  r.publish("1.0.0", { pack: { modules: { "node-red": "4.1.18" } } });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "applied");
  const deploy = r.admin.state.deploys[0];
  assert.equal(deploy.headers["node-red-deployment-type"], "nodes");
  const { pending } = r.state();
  assert.deepEqual(deploy.body.flows, nameDeploy(h.flows(), pending.id));
  assert.equal(pending.version, "1.0.0");
  const file = path.join(r.stateDir, "previous-flows.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), r.before);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // It confirms only after it has run for a while, with the watchdog's
  // deadline moved out of the way.
  const state = r.state();
  state.pending.deadline = real + 10 * 60 * 1000;
  fs.writeFileSync(path.join(r.stateDir, "state.json"), JSON.stringify(state));
  assert.equal((await r.device.check({ startedAt: 0 })).result, "waiting");
  r.tick(61 * 1000);
  // An instance that came up a moment ago, after a restart, waits as well.
  assert.equal(
    (await r.device.check({ startedAt: real + 30 * 1000 })).result,
    "waiting",
  );
  const confirmed = await r.device.check({ startedAt: 0 });
  assert.equal(confirmed.result, "confirmed");
  assert.equal(r.state().current.version, "1.0.0");
  assert.equal(r.state().pending, null);

  // The watchdog sees the confirmation and leaves the flows alone.
  await new Promise((resolve) => {
    setTimeout(resolve, 2500);
  });
  assert.equal(r.admin.state.deploys.length, 1);
  assert.equal(r.state().current.version, "1.0.0");
  assert.equal(
    (await r.device.check({ force: true, startedAt: 0 })).result,
    "up-to-date",
  );
});

test("flows that do not confirm are replaced by the ones before", async (t) => {
  const r = await rig(t);
  r.publish("1.0.0");
  assert.equal((await r.device.check({ startedAt: 0 })).result, "applied");
  await h.waitFor(() => r.admin.state.deploys.length > 1);
  assert.deepEqual(r.admin.state.deploys[1].body.flows, r.before);
  assert.equal(
    r.admin.state.deploys[1].headers["node-red-deployment-type"],
    "nodes",
  );
  assert.deepEqual(
    JSON.parse(
      fs.readFileSync(path.join(r.stateDir, "replaced-flows.json"), "utf8"),
    ),
    r.admin.state.deploys[0].body.flows,
  );
  await h.waitFor(() => r.state().lastResult.result === "rolled-back");
  const state = r.state();
  assert.equal(state.pending, null);
  assert.match(state.refused["1.0.0"], /did not confirm/);
  // The flows before run again, tell it once, whatever the interval says, and
  // pass the refused version over.
  const told = await r.device.check({ startedAt: Date.now() });
  assert.deepEqual([told.result, told.version], ["rolled-back", "1.0.0"]);
  assert.equal(await r.device.check({ startedAt: Date.now() }), null);
  r.tick(61 * 60 * 1000);
  assert.equal(
    (await r.device.check({ startedAt: Date.now() })).result,
    "up-to-date",
  );
});

test("a watchdog that cannot put the flows back says so", async (t) => {
  const r = await rig(t);
  r.publish("1.0.0");
  assert.equal((await r.device.check({ startedAt: 0 })).result, "applied");
  r.admin.state.refuseWith = 500;
  await h.waitFor(
    () => r.state().lastResult.result === "rollback-failed",
    10000,
  );
  assert.match(r.state().lastResult.message, /500/);
});

test("flows Node-RED refuses leave the device as it was", async (t) => {
  const r = await rig(t);
  r.admin.state.refuseWith = 400;
  r.publish("1.0.0");
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "refused");
  assert.match(outcome.message, /400/);
  assert.equal(r.state().pending, null);
  assert.ok(r.state().refused["1.0.0"]);
});

test("a watchdog that cannot start stops the deploy", async (t) => {
  const r = await rig(t, { settings: { nodeBinary: "/nonexistent/node" } });
  r.publish("1.0.0");
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "error");
  assert.match(outcome.message, /watchdog did not start/);
  assert.equal(r.admin.state.deploys.length, 0);
  assert.equal(r.state().pending, null);
});

test("the token is not sent on to another origin", async (t) => {
  const r = await rig(t, { settings: { mode: "check" } });
  r.publish("1.0.0");
  const release = r.github.state.releases[0];
  const storage = [];
  const other = await h.listen((req, res) => {
    storage.push(req.headers);
    const name = req.url.split("/").pop();
    res.end(release.assets[name]);
  });
  t.after(() => other.close());
  r.github.state.redirectTo = other.url;
  assert.equal((await r.device.check({ startedAt: 0 })).result, "available");
  assert.equal(storage.length, 2);
  assert.ok(storage.every((headers) => headers.authorization === undefined));
});

test("an unreachable GitHub is an error, not a refusal", async (t) => {
  const r = await rig(t, {
    settings: { apiUrl: "http://127.0.0.1:1", repository: REPOSITORY },
  });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "error");
});

test("settings come from the properties, then from config.json", () => {
  const dir = h.tempDir();
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ githubToken: "from-file", publicKeys: ["k1", "k2"] }),
  );
  const props = {
    REPOSITORY: "a/b",
    UNIT: "cerbo",
    STATE_DIR: dir,
    ADMIN_TOKEN: "admin",
  };
  const settings = readSettings(
    (n) => props[n],
    Date.now,
    (d) => readConfig(fs, path, d),
  );
  assert.equal(settings.token, "from-file");
  assert.equal(settings.publicKeys, "k1,k2");
  assert.equal(settings.adminToken, "admin");
  assert.equal(settings.mode, "check");
  assert.equal(settings.channel, "stable");
  assert.equal(settings.adminInsecure, true);
  assert.equal(settings.intervalMinutes, 60);

  // The state folder lies in the user folder unless it is named.
  const folders = (extra) => {
    const named = { REPOSITORY: "a/b", UNIT: "cerbo", PUBLIC_KEYS: "k" };
    const { userDir, stateDir } = readSettings(
      (n) => ({ ...named, ...extra })[n],
      Date.now,
    );
    return [userDir, stateDir];
  };
  const usual = "/data/home/nodered/.node-red";
  assert.deepEqual(folders({}), [usual, `${usual}/delivery`]);
  assert.deepEqual(folders({ USER_DIR: "/u" }), ["/u", "/u/delivery"]);
  assert.deepEqual(folders({ STATE_DIR: "/s" }), [usual, "/s"]);

  const base = { ...props, PUBLIC_KEYS: "k" };
  const read = (extra) => () =>
    readSettings((n) => ({ ...base, ...extra })[n], Date.now);
  assert.throws(read({ REPOSITORY: "nope" }), /owner\/name/);
  assert.throws(read({ UNIT: "" }), /UNIT/);
  assert.throws(read({ MODE: "yes" }), /MODE/);
  assert.throws(read({ CHANNEL: "beta" }), /CHANNEL/);
  assert.throws(read({ PUBLIC_KEYS: "" }), /public key/);
  assert.throws(read({ INTERVAL_MINUTES: "0" }), /positive/);
  assert.throws(read({ CONFIRM_SECONDS: "180" }), /240/);
  assert.throws(
    () =>
      readSettings(
        (n) => base[n],
        Date.now,
        () => ({ values: ["x"] }),
      ),
    /values/,
  );
  assert.equal(
    readSettings((n) => ({ ...base, ADMIN_VERIFY_TLS: true })[n], Date.now)
      .adminInsecure,
    false,
  );

  assert.deepEqual(readConfig(fs, path, h.tempDir()), {});
  fs.writeFileSync(path.join(dir, "config.json"), "[1]");
  assert.deepEqual(readConfig(fs, path, dir), {});
  fs.writeFileSync(path.join(dir, "config.json"), "{");
  assert.throws(() => readConfig(fs, path, dir), /cannot be read/);
});

test("the watchdog keeps trying while Node-RED does not answer", async (t) => {
  const r = await rig(t, { settings: { rollbackSeconds: 30 } });
  r.publish("1.0.0");
  assert.equal((await r.device.check({ startedAt: 0 })).result, "applied");
  r.admin.state.refuseWith = 503;
  await h.waitFor(() => r.admin.state.deploys.length > 1);
  r.admin.state.refuseWith = null;
  await h.waitFor(() => r.state().lastResult.result === "rolled-back");
  assert.ok(r.admin.state.deploys.length > 2);
  assert.equal(r.admin.state.flows[0].label, "Before");
});

test("a deploy without an answer is judged by what became of it", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  r.admin.state.drop = true;
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "applied");
  assert.match(outcome.message, /no answer/);
  r.tick(61 * 1000);
  const after = await r.device.check({ startedAt: 0 });
  assert.equal(after.result, "error");
  assert.match(after.message, /not on the device/);
  assert.equal(r.state().current ?? null, null);
  assert.deepEqual(r.state().refused, {});
});

test("a deploy that lost its watchdog is still confirmed", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  r.tick(301 * 1000);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "waiting");
  r.tick(120 * 1000);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "confirmed");
});

test("a deploy that did not arrive is not confirmed when somebody else deploys", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  r.admin.state.drop = true;
  await r.device.check({ startedAt: 0 });
  const edited = h.flows("Before");
  edited[3].name = "changed in the editor";
  r.admin.state.flows = edited;
  r.tick(61 * 1000);
  const after = await r.device.check({ startedAt: 0 });
  assert.equal(after.result, "error");
  assert.match(after.message, /not on the device/);
  assert.equal(r.state().current ?? null, null);
  // What was delivered before stays what the device is held against.
  const file = path.join(r.stateDir, "delivered-flows.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), r.before);
});

test("a replace that meets the report of a rollback still counts", async (t) => {
  const r = await rig(t, {
    enrolled: false,
    settings: { confirmSeconds: 300 },
  });
  r.publish("1.0.0");
  fs.writeFileSync(
    path.join(r.stateDir, "state.json"),
    JSON.stringify({ lastResult: { result: "rolled-back", version: "0.9.0" } }),
  );
  const told = await r.device.check({ replace: true, startedAt: 0 });
  assert.equal(told.result, "rolled-back");
  const next = await r.device.check({ startedAt: 0 });
  assert.deepEqual([next.result, next.version], ["applied", "1.0.0"]);
  assert.equal(r.state().replaceNext, undefined);
});

test("a deploy that arrived is confirmed although somebody changed it since", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  const edited = nameDeploy(h.flows(), r.state().pending.id);
  // The one node the release changes: nothing of it stands as it was sent.
  edited[0].label = "renamed in the editor";
  r.admin.state.flows = edited;
  r.tick(61 * 1000);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "confirmed");
  assert.equal(
    (await r.device.check({ force: true, startedAt: 0 })).result,
    "changed-on-device",
  );
});

test("an answer that takes until the watchdog's turn confirms nothing", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  r.tick(290 * 1000);
  r.admin.state.beforeRead = () => r.tick(8 * 1000);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "waiting");
  assert.equal(r.state().pending.version, "1.0.0");

  // The same when the watchdog has begun while the answer was under way, with a
  // clock that says otherwise.
  r.tick(-60 * 1000);
  r.admin.state.beforeRead = () => {
    const state = r.state();
    state.pending.rollbackUntil = 1;
    fs.writeFileSync(
      path.join(r.stateDir, "state.json"),
      JSON.stringify(state),
    );
  };
  assert.equal((await r.device.check({ startedAt: 0 })).result, "waiting");
  assert.equal(r.state().current ?? null, null);
});

test("the time a deploy took does not count as time the new flows ran", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  r.admin.state.beforeDeploy = () => r.tick(55 * 1000);
  await r.device.check({ startedAt: 0 });
  r.tick(6 * 1000);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "waiting");
  r.tick(55 * 1000);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "confirmed");
});

test("flows put in the place of a deploy are not confirmed by its instance", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  r.tick(61 * 1000);
  r.admin.state.beforeRead = () => {
    r.admin.state.flows = r.before;
  };
  const after = await r.device.check({ startedAt: 0 });
  assert.equal(after.result, "error");
  assert.match(after.message, /not on the device/);
  assert.equal(r.state().current ?? null, null);
});

test("an instance that was stopped while it asked confirms nothing", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  r.tick(61 * 1000);
  let running = true;
  const isRunning = () => running;
  // The editor deploys everything again, the same flows with the same name.
  r.admin.state.beforeRead = () => {
    running = false;
  };
  const stopped = await r.device.check({ startedAt: 0, isRunning });
  assert.equal(stopped.result, "waiting");
  assert.equal(r.state().pending.version, "1.0.0");
});

test("a run that outlasts its instance deploys nothing", async (t) => {
  let running = true;
  const stop = () => {
    running = false;
  };
  const isRunning = () => running;
  const r = await rig(t, { onSpawn: stop });
  r.publish("1.0.0");
  r.admin.state.beforeRead = stop;
  assert.equal(await r.device.check({ startedAt: 0, isRunning }), null);
  assert.ok(!fs.existsSync(path.join(r.stateDir, "state.json")));

  // Stopped as late as with the start of the watchdog.
  running = true;
  r.admin.state.beforeRead = null;
  const late = await r.device.check({ startedAt: 0, isRunning });
  assert.equal(late.result, "waiting");
  assert.equal(r.state().pending, null);
  assert.equal(r.admin.state.deploys.length, 0);
});

test("a module that only came with another one holds the release back", async (t) => {
  const r = await rig(t);
  const { userDir } = r.settings;
  const folder = path.join(userDir, "node_modules", "suncalc");
  fs.mkdirSync(folder, { recursive: true });
  const write = (where, content) =>
    fs.writeFileSync(path.join(where, "package.json"), JSON.stringify(content));
  write(folder, { version: "1.9.0" });
  write(userDir, { dependencies: {} });
  r.publish("1.0.0", { pack: { modules: { suncalc: "1.9.0" } } });
  const held = await r.device.check({ startedAt: 0 });
  assert.equal(held.result, "blocked");
  assert.match(held.message, /suncalc/);
  write(userDir, { dependencies: { suncalc: "^1.9.0" } });
  const next = await r.device.check({ force: true, startedAt: 0 });
  assert.equal(next.result, "applied");
});

test("an answer to the deploy that never ends leaves time to confirm", async (t) => {
  const r = await rig(t, {
    settings: { confirmSeconds: 300, adminRequestSeconds: 0.5 },
  });
  r.publish("1.0.0");
  r.admin.state.trickle = true;
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "applied");
  assert.match(outcome.message, /no answer/);
  r.tick(61 * 1000);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "confirmed");
});

test("flows that Node-RED took and did not start are not confirmed", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  r.admin.state.start = null;
  await r.device.check({ startedAt: 0 });
  r.tick(61 * 1000);
  const early = await r.device.check({ startedAt: 0 });
  assert.equal(early.result, "waiting");
  assert.match(early.message, /did not start/);
  // Nobody is left to return to the flows before.
  r.tick(400 * 1000);
  const late = await r.device.check({ startedAt: 0 });
  assert.equal(late.result, "rollback-failed");
  assert.match(late.message, /previous-flows\.json/);
  assert.equal(r.state().current ?? null, null);
  assert.match(r.state().refused["1.0.0"], /did not start/);
});

test("what somebody deploys while the watchdog returns is kept", async (t) => {
  const r = await rig(t, { settings: { rollbackSeconds: 30 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  const edited = h.flows("Edited meanwhile");
  r.admin.state.afterRead = () => {
    r.admin.state.afterRead = null;
    r.admin.state.flows = edited;
  };
  await h.waitFor(() => r.state().lastResult.result === "rolled-back");
  assert.deepEqual(r.admin.state.flows, r.before);
  const file = path.join(r.stateDir, "replaced-flows.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), edited);
});

test("a return leaves the module list of the editor as it is", async (t) => {
  const r = await rig(t, { settings: { rollbackSeconds: 30 } });
  const config = { id: "global1", type: "global-config", env: [] };
  const withList = (nodes, modules) => [...nodes, { ...config, modules }];
  r.admin.state.flows = withList(r.before, { old: "1.0.0" });
  r.publish("1.0.0", { pack: { nodes: withList(h.flows(), {}) } });
  await r.device.check({ replace: true, startedAt: 0 });
  const list = { old: "1.0.0", added: "2.0.0" };
  r.admin.state.flows = withList(h.flows(), list);
  await h.waitFor(() => r.state().lastResult.result === "rolled-back");
  assert.deepEqual(r.admin.state.flows, withList(r.before, list));
});

test("a watchdog whose deploy was given up touches nothing", async (t) => {
  const r = await rig(t, { settings: { rollbackSeconds: 30 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  r.admin.state.afterRead = () => {
    const state = r.state();
    state.pending = null;
    fs.writeFileSync(
      path.join(r.stateDir, "state.json"),
      JSON.stringify(state),
    );
    r.admin.state.seen = true;
  };
  await h.waitFor(() => r.admin.state.seen);
  await new Promise((resolve) => {
    setTimeout(resolve, 500);
  });
  assert.equal(r.admin.state.deploys.length, 1);
  assert.ok(!fs.existsSync(path.join(r.stateDir, "replaced-flows.json")));
});

test("keys that do not read keep a deploy from being confirmed", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  r.tick(61 * 1000);
  const broken = createDevice(
    modules,
    { ...r.settings, publicKeys: "garbage" },
    { watchdogSource },
  );
  await assert.rejects(broken.check({ startedAt: 0 }));
  assert.equal(r.state().pending.version, "1.0.0");
});

test("a redirect to no address and an endless answer are errors", async (t) => {
  const r = await rig(t, { settings: { requestSeconds: 0.3 } });
  r.github.state.answer = { status: 302, headers: { Location: "http://[" } };
  const redirected = await r.device.check({ force: true, startedAt: 0 });
  assert.equal(redirected.result, "error");
  assert.match(redirected.message, /no valid address/);

  const slow = await h.listen((req, res) => {
    const drip = setInterval(() => res.write(" "), 50);
    res.on("close", () => clearInterval(drip));
  });
  t.after(() => slow.close());
  await assert.rejects(r.device.request(slow.url), /took too long|broke off/);
});

test("an answer that is too large is not kept", async (t) => {
  const r = await rig(t);
  const large = await h.listen((req, res) => res.end("x".repeat(2000)));
  t.after(() => large.close());
  await assert.rejects(
    r.device.request(large.url, { maxBytes: 1999 }),
    /more than the 1999 bytes/,
  );
  const whole = await r.device.request(large.url, { maxBytes: 2000 });
  assert.equal(whole.body.length, 2000);

  r.publish("1.0.0", { signature: "A".repeat(2000) });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "error");
  assert.match(outcome.message, /more than the 1024 bytes/);
});

test("a package that unpacks to too much is refused", async (t) => {
  const r = await rig(t);
  const filler = "x".repeat(33 * 1024 * 1024);
  r.publish("1.0.0", { pack: { manifest: { filler } } });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "refused");
  assert.match(outcome.message, /larger than/);
});

test("redirects do not prolong the time limit of a request", async (t) => {
  const r = await rig(t);
  const hops = await h.listen((req, res) => {
    setTimeout(() => {
      res.writeHead(302, { Location: "/again" });
      res.end();
    }, 300);
  });
  t.after(() => hops.close());
  await assert.rejects(
    r.device.request(hops.url, { limitSeconds: 0.5 }),
    /took too long|broke off/,
  );
});

test("no deploy starts while the watchdog puts the flows back", async (t) => {
  const r = await rig(t, { settings: { rollbackSeconds: 30 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  r.admin.state.refuseWith = 503;
  await h.waitFor(() => r.admin.state.deploys.length > 1);
  r.publish("1.0.1");
  const during = await r.device.check({ force: true, startedAt: 0 });
  assert.equal(during.result, "waiting");
  assert.match(during.message, /putting the flows before back.*again/);
  assert.equal(r.state().lastResult.result, "rolling-back");
  const file = path.join(r.stateDir, "previous-flows.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), r.before);

  r.admin.state.refuseWith = null;
  await h.waitFor(() => r.state().lastResult.result === "rolled-back");
  const told = await r.device.check({ force: true, startedAt: 0 });
  assert.equal(told.result, "rolled-back");
  // The check that was asked for follows by itself.
  const next = await r.device.check({ startedAt: 0 });
  assert.deepEqual([next.result, next.version], ["applied", "1.0.1"]);
});

test("a watchdog that ended while it put the flows back blocks nothing for good", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  const state = r.state();
  state.pending.rollbackUntil = state.pending.deadline;
  fs.writeFileSync(path.join(r.stateDir, "state.json"), JSON.stringify(state));
  r.tick(301 * 1000);
  assert.equal((await r.device.check({ startedAt: 0 })).result, "waiting");
  r.tick(300 * 1000);
  const after = await r.device.check({ startedAt: 0 });
  assert.equal(after.result, "rollback-failed");
  assert.match(after.message, /previous-flows\.json/);
  assert.equal(r.state().pending, null);
});

test("a watchdog leaves a later attempt at the same version alone", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 1 } });
  r.publish("1.0.0");
  await r.device.check({ startedAt: 0 });
  const state = r.state();
  state.pending.deadline += 10 * 60 * 1000;
  fs.writeFileSync(path.join(r.stateDir, "state.json"), JSON.stringify(state));
  await new Promise((resolve) => {
    setTimeout(resolve, 2000);
  });
  assert.equal(r.admin.state.deploys.length, 1);
  assert.deepEqual(r.state().refused, {});
  assert.equal(r.state().pending.version, "1.0.0");
});

test("the newest release is found on a later page of the list", async (t) => {
  const r = await rig(t, { settings: { mode: "check" } });
  for (let patch = 0; patch < 100; patch += 1)
    r.github.state.releases.push({ tag: `other-v1.0.${patch}`, assets: {} });
  r.publish("1.0.0");
  const outcome = await r.device.check({ startedAt: 0 });
  assert.deepEqual([outcome.result, outcome.version], ["available", "1.0.0"]);
});

test("a change on the device is reported and not undone", async (t) => {
  const r = await rig(t, { settings: { confirmSeconds: 300 } });
  const edited = r.before.map((n) =>
    n.id === "n1" ? { ...n, name: "by hand" } : n,
  );
  r.admin.state.flows = edited;
  const idle = await r.device.check({ startedAt: 0 });
  assert.equal(idle.result, "changed-on-device");
  assert.match(idle.message, /by hand \(n1\)/);

  r.publish("1.0.0");
  const held = await r.device.check({ force: true, startedAt: 0 });
  assert.equal(held.result, "changed-on-device");
  assert.match(held.message, /would undo/);
  assert.equal(r.admin.state.deploys.length, 0);
  assert.deepEqual(r.state().refused, {});

  // A release that holds the change goes through without a question.
  r.publish("1.1.0", {
    pack: {
      nodes: h
        .flows()
        .map((n) => (n.id === "n1" ? { ...n, name: "by hand" } : n)),
    },
  });
  const taken = await r.device.check({ force: true, startedAt: 0 });
  assert.equal(taken.result, "applied");
  assert.equal(taken.version, "1.1.0");
});

test("the first release asks before it replaces what runs", async (t) => {
  const r = await rig(t, {
    enrolled: false,
    settings: { confirmSeconds: 300 },
  });
  r.publish("1.0.0");
  const asked = await r.device.check({ startedAt: 0 });
  assert.equal(asked.result, "changed-on-device");
  assert.match(asked.message, /nothing was delivered/);
  assert.equal(r.admin.state.deploys.length, 0);
  const taken = await r.device.check({ replace: true, startedAt: 0 });
  assert.equal(taken.result, "applied");
});

test("a release the device runs already is taken without a deploy", async (t) => {
  const r = await rig(t, { enrolled: false });
  r.publish("1.0.0", { pack: { nodes: r.before } });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "confirmed");
  assert.equal(r.admin.state.deploys.length, 0);
  assert.equal(r.state().current.version, "1.0.0");
  assert.equal(
    (await r.device.check({ force: true, startedAt: 0 })).result,
    "up-to-date",
  );
});

test("a deploy in the editor at the same moment wins", async (t) => {
  const r = await rig(t);
  r.publish("1.0.0");
  r.admin.state.afterRead = () => {
    r.admin.state.flows = [...r.before, { id: "late", type: "debug" }];
  };
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "waiting");
  assert.match(outcome.message, /editor/);
  assert.equal(r.state().pending, null);
  assert.deepEqual(r.state().refused, {});
  assert.equal(r.admin.state.flows.length, 5);
});

test("values of the device are put in, and missing ones hold the release", async (t) => {
  const values = {};
  const r = await rig(t, { settings: { confirmSeconds: 300, values } });
  const nodes = [
    ...h.flows(),
    { id: "v", type: "function", z: "tab1", func: 'return "@device:CAR_ID@";' },
  ];
  r.publish("1.0.0", { pack: { nodes } });
  const blocked = await r.device.check({ startedAt: 0 });
  assert.equal(blocked.result, "blocked");
  assert.match(blocked.message, /CAR_ID/);
  values.CAR_ID = "SECRET1";
  const outcome = await r.device.check({ force: true, startedAt: 0 });
  assert.equal(outcome.result, "applied");
  const sent = r.admin.state.deploys[0].body.flows.find((n) => n.id === "v");
  assert.equal(sent.func, 'return "SECRET1";');
  assert.ok(!JSON.stringify(r.state()).includes("SECRET1"));
});

test("a package with a value taken out by hand is refused", async (t) => {
  const r = await rig(t);
  r.publish("1.0.0", {
    pack: {
      nodes: [...h.flows(), { id: "v", type: "debug", name: "VIN-REDACTED" }],
    },
  });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "refused");
  assert.match(outcome.message, /VIN-REDACTED/);
  assert.equal(r.admin.state.deploys.length, 0);
});

test("a node type the device lacks holds the release", async (t) => {
  const r = await rig(t);
  r.publish("1.0.0", {
    pack: { nodes: [...h.flows(), { id: "v", type: "tuya", z: "tab1" }] },
  });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "blocked");
  assert.match(outcome.message, /tuya/);
});

test("nothing is deployed while the installation is busy", async (t) => {
  let answer = '{"running":true}';
  const busy = await h.listen((req, res) => res.end(answer));
  t.after(() => busy.close());
  const r = await rig(t, {
    settings: { holdUrl: busy.url, confirmSeconds: 300 },
  });
  r.publish("1.0.0");
  for (const text of ['{"running":true}', "{}", "no json"]) {
    answer = text;
    const held = await r.device.check({ startedAt: 0 });
    assert.equal(held.result, "waiting", text);
    assert.equal(r.admin.state.deploys.length, 0);
  }
  // It looks again with the next minute, not with the next interval.
  answer = '{"running":false}';
  assert.equal((await r.device.check({ startedAt: 0 })).result, "applied");
});

test("a token GitHub does not accept is named as the reason", async (t) => {
  const r = await rig(t);
  r.publish("1.0.0");
  const cases = [
    [{ status: 401 }, /wrong, expired or revoked/],
    [{ status: 404 }, /token does not reach example\/installation/],
    [
      { status: 403, headers: { "x-ratelimit-remaining": "0" } },
      /no more requests/,
    ],
  ];
  for (const [answer, message] of cases) {
    r.github.state.answer = answer;
    const outcome = await r.device.check({ force: true, startedAt: 0 });
    assert.equal(outcome.result, "error");
    assert.match(outcome.message, message);
    assert.ok(!outcome.message.includes("secret-token"));
  }
  assert.deepEqual(r.state().refused, {});
});
