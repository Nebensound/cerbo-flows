"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const test = require("node:test");
const url = require("node:url");
const zlib = require("node:zlib");

const { createDevice, readSettings, readConfig } = require("../src/device.js");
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
  const stateDir = h.tempDir();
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
    stateDir,
    nodeBinary: process.execPath,
    intervalMinutes: 60,
    confirmSeconds: 0.5,
    now: () => clock,
    ...overrides.settings,
  };
  const device = createDevice(modules, settings, { watchdogSource });
  t.after(() => {
    github.server.close();
    admin.server.close();
  });
  const publish = (version, options = {}) => {
    const tag = `cerbo-v${version}`;
    const archive = h.pack({ version, ...options.pack });
    const signature =
      options.signature || h.sign(archive, (options.key || key).privateKey);
    github.state.releases.push({
      tag,
      prerelease: options.prerelease,
      assets: { [`${tag}.tar.gz`]: archive, [`${tag}.tar.gz.sig`]: signature },
    });
  };
  const state = () =>
    JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const tick = (ms) => {
    clock += ms;
  };
  return { device, github, admin, before, stateDir, publish, state, tick, key };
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
  r.publish("1.0.0", { pack: { modules: { "node-red": "4.1.18" } } });
  const outcome = await r.device.check({ startedAt: 0 });
  assert.equal(outcome.result, "applied");
  const deploy = r.admin.state.deploys[0];
  assert.equal(deploy.headers["node-red-deployment-type"], "full");
  assert.deepEqual(deploy.body, h.flows());
  assert.equal(r.state().pending.version, "1.0.0");
  const saved = JSON.parse(
    fs.readFileSync(path.join(r.stateDir, "previous-flows.json"), "utf8"),
  );
  assert.deepEqual(saved, r.before);

  // The instance that applied does not confirm; a later one does.
  assert.equal((await r.device.check({ startedAt: 0 })).result, "waiting");
  r.tick(1000);
  const confirmed = await r.device.check({
    startedAt: r.state().pending.requestedAt + 500,
  });
  assert.equal(confirmed.result, "confirmed");
  assert.equal(r.state().current.version, "1.0.0");
  assert.equal(r.state().pending, null);

  // The watchdog sees the confirmation and leaves the flows alone.
  await new Promise((resolve) => {
    setTimeout(resolve, 2500);
  });
  assert.equal(r.admin.state.deploys.length, 1);
  assert.equal(r.state().current.version, "1.0.0");
});

test("flows that do not confirm are replaced by the ones before", async (t) => {
  const r = await rig(t);
  r.publish("1.0.0");
  assert.equal((await r.device.check({ startedAt: 0 })).result, "applied");
  await h.waitFor(() => r.admin.state.deploys.length === 2);
  assert.deepEqual(r.admin.state.deploys[1].body, r.before);
  assert.equal(
    r.admin.state.deploys[1].headers["node-red-deployment-type"],
    "full",
  );
  await h.waitFor(() => r.state().lastResult.result === "rolled-back");
  const state = r.state();
  assert.equal(state.pending, null);
  assert.match(state.refused["1.0.0"], /did not confirm/);
  // The flows before run again and pass the refused version over.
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

  const base = { ...props, PUBLIC_KEYS: "k" };
  const read = (extra) => () =>
    readSettings((n) => ({ ...base, ...extra })[n], Date.now);
  assert.throws(read({ REPOSITORY: "nope" }), /owner\/name/);
  assert.throws(read({ UNIT: "" }), /UNIT/);
  assert.throws(read({ MODE: "yes" }), /MODE/);
  assert.throws(read({ CHANNEL: "beta" }), /CHANNEL/);
  assert.throws(read({ PUBLIC_KEYS: "" }), /public key/);
  assert.throws(read({ INTERVAL_MINUTES: "0" }), /positive/);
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
