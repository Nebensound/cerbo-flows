// The delivery flow in a real Node-RED. It is not part of the repository, so
// these tests run only where NODE_RED names an installed one:
//
//   npm install --prefix /tmp/node-red node-red@4.1.18
//   NODE_RED=/tmp/node-red/node_modules/node-red node --test delivery/test/node-red.test.js

"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");

const { subflow } = require("../src/build.js");
const { DELIVERY_SUBFLOW_ID } = require("../src/core.js");
const h = require("./helpers.js");

const { NODE_RED } = process.env;
const REPOSITORY = "example/installation";

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// The subflow with its times shortened, so that a test takes seconds.
function quickSubflow() {
  const swap = (text, from, to) => {
    assert.ok(text.includes(from), from);
    return text.replace(from, to);
  };
  return subflow().map((node) => {
    if (node.type === "inject")
      return { ...node, repeat: "1", onceDelay: "0.5" };
    if (node.type !== "function") return node;
    let { func } = node;
    func = swap(func, "settleSeconds: 60", "settleSeconds: 4");
    func = swap(func, "settings.confirmSeconds < 240", "false");
    func = swap(func, "rollbackSeconds: 600", "rollbackSeconds: 40");
    return { ...node, func };
  });
}

// A Node-RED that is started again when it ends, as on the device.
async function start(t) {
  const userDir = h.tempDir();
  const stateDir = path.join(userDir, "delivery");
  fs.mkdirSync(stateDir);
  const key = h.keyPair();
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      publicKeys: [key.publicKey],
      githubToken: "secret-token",
      values: { CAR_ID: "X1" },
    }),
  );
  const github = await h.fakeGithub(REPOSITORY);
  const port = await freePort();
  const marks = path.join(userDir, "marks.log");
  const mark = (id, name, extra = "") => ({
    id,
    type: "function",
    z: "tab1",
    name,
    func: "return msg;",
    outputs: 1,
    initialize: `fs.appendFileSync(${JSON.stringify(marks)}, "${name}\\n");\n${extra}`,
    libs: [{ var: "fs", module: "fs" }],
    x: 200,
    y: 100,
    wires: [[]],
  });
  const flows = (changing, ...more) => [
    { id: "tab1", type: "tab", label: "Main", disabled: false, info: "" },
    ...quickSubflow(),
    {
      id: "inst1",
      type: `subflow:${DELIVERY_SUBFLOW_ID}`,
      z: "tab1",
      name: "",
      env: Object.entries({
        REPOSITORY,
        UNIT: "cerbo",
        MODE: "apply",
        API_URL: github.server.url,
        ADMIN_URL: `http://127.0.0.1:${port}`,
        STATE_DIR: stateDir,
        NODE_BINARY: process.execPath,
        INTERVAL_MINUTES: "0.01",
        CONFIRM_SECONDS: "12",
      }).map(([name, value]) => ({ name, value, type: "str" })),
      x: 100,
      y: 40,
      wires: [[]],
    },
    mark("steady", "steady"),
    changing,
    ...more,
  ];
  fs.writeFileSync(
    path.join(userDir, "flows.json"),
    JSON.stringify(flows(mark("changing", "one"))),
  );
  fs.writeFileSync(
    path.join(userDir, "settings.js"),
    `module.exports = { uiPort: ${port}, uiHost: "127.0.0.1", flowFile: "flows.json", credentialSecret: "test", functionExternalModules: true, telemetry: { enabled: false } };`,
  );
  let ended = false;
  let child;
  let starts = 0;
  const log = [];
  const run = () => {
    if (ended) return;
    starts += 1;
    child = childProcess.spawn(
      process.execPath,
      [path.join(NODE_RED, "red.js"), "-u", userDir],
      {
        env: {
          ...process.env,
          NO_PROXY: "127.0.0.1",
          // No module can be installed.
          npm_config_registry: "http://127.0.0.1:1",
          npm_config_fetch_retries: "0",
        },
      },
    );
    child.stdout.on("data", (data) => log.push(String(data)));
    child.stderr.on("data", (data) => log.push(String(data)));
    child.on("exit", () => {
      if (!ended) setTimeout(run, 300);
    });
  };
  run();
  t.after(() => {
    ended = true;
    child.kill("SIGKILL");
    github.server.close();
  });
  const publish = (version, nodes) => {
    const archive = h.pack({ version, nodes });
    github.state.releases.push({
      tag: `cerbo-v${version}`,
      assets: {
        [`cerbo-${version}.tar.gz`]: archive,
        [`cerbo-${version}.tar.gz.sig`]: h.sign(archive, key.privateKey),
      },
    });
  };
  const state = () => {
    try {
      return JSON.parse(
        fs.readFileSync(path.join(stateDir, "state.json"), "utf8"),
      );
    } catch {
      return {};
    }
  };
  const until = async (what, predicate) => {
    try {
      await h.waitFor(predicate, 45000);
    } catch {
      assert.fail(
        `${what}: ${JSON.stringify(state())}\n${log.join("").slice(-3000)}`,
      );
    }
  };
  return {
    flows,
    mark,
    publish,
    state,
    until,
    url: `http://127.0.0.1:${port}`,
    stateDir,
    marks: () => fs.readFileSync(marks, "utf8").trim().split("\n"),
    starts: () => starts,
  };
}

test(
  "a delivery restarts only what changed, and keeps changes made on the device",
  { skip: !NODE_RED, timeout: 100000 },
  async (t) => {
    const r = await start(t);
    // What runs is released first, and taken without a deploy.
    r.publish("1.0.0", r.flows(r.mark("changing", "one")));
    await r.until("1.0.0", () => r.state().current?.version === "1.0.0");
    assert.deepEqual(r.marks().sort(), ["one", "steady"]);

    const two = r.mark("changing", "two", '// "@device:CAR_ID@"');
    r.publish("1.1.0", r.flows(two));
    await r.until("1.1.0", () => r.state().current?.version === "1.1.0");
    assert.deepEqual(r.marks().sort(), ["one", "steady", "two"]);
    assert.equal(r.starts(), 1);

    const headers = { "Node-RED-API-Version": "v2" };
    const running = await (await fetch(`${r.url}/flows`, { headers })).json();
    const changed = running.flows.find((node) => node.id === "changing");
    assert.match(changed.initialize, /"X1"/);
    await r.until(
      "up to date",
      () => r.state().lastResult.result === "up-to-date",
    );

    // Somebody changes a node in the editor.
    changed.name = "by hand";
    await fetch(`${r.url}/flows`, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "Node-RED-Deployment-Type": "nodes",
      },
      body: JSON.stringify(running),
    });
    r.publish("1.2.0", r.flows(r.mark("changing", "three")));
    await r.until(
      "the change is seen",
      () =>
        r.state().lastResult.result === "changed-on-device" &&
        r.state().lastResult.version === "1.2.0",
    );
    assert.ok(!r.marks().includes("three"));
  },
);

test(
  "flows that bring Node-RED down are replaced by the ones before",
  { skip: !NODE_RED, timeout: 100000 },
  async (t) => {
    const r = await start(t);
    r.publish("1.0.0", r.flows(r.mark("changing", "one")));
    await r.until("1.0.0", () => r.state().current?.version === "1.0.0");
    r.publish(
      "1.1.0",
      r.flows(
        r.mark(
          "changing",
          "crash",
          'setTimeout(() => { Promise.reject(new Error("down")); }, 1500);',
        ),
      ),
    );
    await r.until("the crash", () => r.starts() > 2);
    await r.until("the return", () => {
      const names = r.marks();
      return names.lastIndexOf("one") > names.lastIndexOf("crash");
    });
    assert.equal(r.state().current.version, "1.0.0");
    assert.match(r.state().refused["1.1.0"], /did not confirm/);
    const starts = r.starts();
    await new Promise((resolve) => {
      setTimeout(resolve, 4000);
    });
    assert.equal(r.starts(), starts);
  },
);

test(
  "flows that Node-RED takes and does not start are replaced by the ones before",
  { skip: !NODE_RED, timeout: 100000 },
  async (t) => {
    const r = await start(t);
    r.publish("1.0.0", r.flows(r.mark("changing", "one")));
    await r.until("1.0.0", () => r.state().current?.version === "1.0.0");
    // Node-RED starts nothing of a deploy that needs a module it cannot install.
    const needy = r.mark("changing", "needy");
    needy.libs.push({ var: "missing", module: "delivery-test-missing" });
    r.publish("1.1.0", r.flows(needy));
    await r.until(
      "the return",
      () => r.marks().filter((name) => name === "one").length === 2,
    );
    await r.until("the end", () => !r.state().pending);
    assert.match(r.state().refused["1.1.0"], /did not confirm/);
    assert.equal(r.state().current.version, "1.0.0");
    assert.deepEqual(r.marks().sort(), ["one", "one", "steady"]);
  },
);
