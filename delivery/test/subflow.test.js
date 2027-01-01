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
const vm = require("node:vm");
const zlib = require("node:zlib");

const { subflow, FUNCTION_ID } = require("../src/build.js");
const { DELIVERY_SUBFLOW_ID } = require("../src/core.js");
const h = require("./helpers.js");

const written = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "delivery.json"), "utf8"),
);

test("delivery.json is what the build writes from the sources", () => {
  assert.deepEqual(written, subflow());
});

test("the subflow keeps its fixed identifiers", () => {
  assert.equal(written[0].id, DELIVERY_SUBFLOW_ID);
  assert.equal(written[0].type, "subflow");
  for (const node of written.slice(1))
    assert.equal(node.z, DELIVERY_SUBFLOW_ID);
  const ids = written.map((node) => node.id);
  assert.equal(new Set(ids).size, ids.length);
});

// The globals a function node sees: Node-RED runs its code in a context of
// its own that holds these and the JavaScript built-ins, not those of Node.js.
// Its timers are left out here: Node-RED clears them when the node stops, and a
// run must end all the same.
const SANDBOX = {
  console,
  Buffer,
  Date,
};

// Runs the function node's body as Node-RED would: an async function in that
// context, with the node's modules and the objects of the runtime.
function functionNode(props) {
  const fn = written.find((node) => node.id === FUNCTION_ID);
  const libs = fn.libs.map((lib) => lib.var);
  const sandbox = vm.createContext({ ...SANDBOX });
  const body = vm.runInContext(
    `(async function (msg, node, context, env, ${libs.join(", ")}) {\n${fn.func}\n})`,
    sandbox,
  );
  const init = vm.runInContext(
    `(function (context) {\n${fn.initialize}\n})`,
    sandbox,
  );
  const store = new Map();
  const context = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) };
  const events = { status: [], sent: [], warned: [], errors: [] };
  const node = {
    status: (s) => events.status.push(s),
    send: (m) => events.sent.push(m),
    warn: (w) => events.warned.push(w),
    error: (e) => events.errors.push(e),
  };
  const env = { get: (name) => props[name] };
  const mods = {
    modHttp: http,
    modHttps: https,
    modFs: fs,
    modPath: path,
    modZlib: zlib,
    modCrypto: crypto,
    modChildProcess: childProcess,
    modUrl: url,
    modTimers: timers,
  };
  init(context);
  return {
    events,
    context,
    run: (msg) =>
      body(msg, node, context, env, ...libs.map((name) => mods[name])),
  };
}

test("the function node checks and reports through Node-RED", async (t) => {
  const key = h.keyPair();
  const github = await h.fakeGithub("example/installation");
  const admin = await h.fakeAdmin(h.flows());
  t.after(() => {
    github.server.close();
    admin.server.close();
  });
  const archive = h.pack({ version: "2.0.0" });
  github.state.releases.push({
    tag: "cerbo-v2.0.0",
    assets: {
      "cerbo-2.0.0.tar.gz": archive,
      "cerbo-2.0.0.tar.gz.sig": h.sign(archive, key.privateKey),
    },
  });
  const stateDir = h.tempDir();
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({ publicKeys: [key.publicKey] }),
  );
  const properties = {
    REPOSITORY: "example/installation",
    UNIT: "cerbo",
    STATE_DIR: stateDir,
    API_URL: github.server.url,
    ADMIN_URL: admin.server.url,
  };
  const node = functionNode(properties);

  assert.equal(await node.run({ payload: "tick" }), null);
  assert.equal(node.events.sent[0].payload.result, "available");
  assert.equal(node.events.sent[0].payload.version, "2.0.0");
  assert.equal(node.events.status[0].fill, "blue");

  // Within the interval only a forced check runs.
  await node.run({ payload: "tick" });
  assert.equal(node.events.sent.length, 1);
  await node.run({ payload: "check" });
  assert.equal(node.events.sent.length, 2);

  // A run does nothing while another one holds the state folder, also one of
  // another instance of the subflow that spells the folder differently.
  const link = path.join(h.tempDir(), "link");
  fs.symlinkSync(stateDir, link);
  const other = functionNode({ ...properties, STATE_DIR: `${link}/` });
  await Promise.all([
    node.run({ payload: "check" }),
    other.run({ payload: "check" }),
  ]);
  assert.equal(node.events.sent.length, 3);
  assert.equal(other.events.sent.length, 0);
  await other.run({ payload: "check" });
  assert.equal(other.events.sent.length, 1);
});

test("the function node reports refusals and settings it cannot read", async () => {
  const broken = functionNode({ REPOSITORY: "nope", STATE_DIR: h.tempDir() });
  await broken.run({ payload: "tick" });
  assert.equal(broken.events.errors.length, 1);
  assert.equal(broken.events.status[0].fill, "red");

  const stateDir = h.tempDir();
  const unreachable = functionNode({
    REPOSITORY: "a/b",
    UNIT: "cerbo",
    STATE_DIR: stateDir,
    PUBLIC_KEYS: h.keyPair().publicKey,
    API_URL: "http://127.0.0.1:1",
  });
  await unreachable.run({ payload: "tick" });
  assert.equal(unreachable.events.sent[0].payload.result, "error");
  assert.equal(unreachable.events.warned.length, 1);
});
