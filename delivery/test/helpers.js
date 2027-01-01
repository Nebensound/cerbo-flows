// What the tests of the delivery flow share: a package as the pipeline is to
// build it, a key pair, and stand-ins for GitHub and for the Admin API of
// Node-RED, served on the loopback interface.

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const { DELIVERY_SUBFLOW_ID } = require("../src/core.js");

// One ustar header and its data; `type` "0" is a file, "L" a GNU long name,
// "x" a PAX header.
function tarEntry(name, data, type = "0", prefix = "") {
  const header = Buffer.alloc(512, 0);
  header.write(name.slice(0, 100), 0, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write(type, 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  header.write(prefix, 345, "utf8");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return Buffer.concat([header, data, padding]);
}

function tar(files) {
  const parts = Object.entries(files).map(([name, data]) =>
    tarEntry(name, Buffer.from(data)),
  );
  return Buffer.concat([...parts, Buffer.alloc(1024, 0)]);
}

function keyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { privateKey, publicKey: raw.toString("base64") };
}

// Flows that use the delivery subflow, as a delivered flow file must.
function flows(label = "Main") {
  return [
    { id: "tab1", type: "tab", label },
    {
      id: DELIVERY_SUBFLOW_ID,
      type: "subflow",
      name: "Delivery",
      in: [],
      out: [],
    },
    {
      id: "inst1",
      type: `subflow:${DELIVERY_SUBFLOW_ID}`,
      z: "tab1",
      wires: [],
    },
    { id: "n1", type: "debug", z: "tab1", wires: [] },
  ];
}

function pack({
  unit = "cerbo",
  version = "1.0.0",
  nodes = flows(),
  modules = {},
  manifest = {},
}) {
  const body = {
    unit,
    version,
    commit: "0123456789abcdef0123456789abcdef01234567",
    modules,
    ...manifest,
  };
  return zlib.gzipSync(
    tar({
      "manifest.json": JSON.stringify(body),
      "flows.json": JSON.stringify(nodes),
    }),
  );
}

function sign(archive, privateKey) {
  return Buffer.from(crypto.sign(null, archive, privateKey).toString("base64"));
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      server.url = `http://127.0.0.1:${server.address().port}`;
      resolve(server);
    });
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

// GitHub: GET /repos/<repo>/releases and the assets under /assets/<name>.
// A release is { tag, prerelease, assets: { name: Buffer } }.
async function fakeGithub(repository) {
  const seen = [];
  const state = { releases: [], failAssets: false };
  const server = await listen(async (req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (state.answer) {
      res.writeHead(state.answer.status, state.answer.headers || {});
      res.end("{}");
      return;
    }
    if (req.url.startsWith(`/repos/${repository}/releases`)) {
      const listing = state.releases.map((release) => ({
        tag_name: release.tag,
        draft: Boolean(release.draft),
        prerelease: Boolean(release.prerelease),
        assets: Object.keys(release.assets).map((name) => ({
          name,
          url: `${server.url}/assets/${release.tag}/${name}`,
        })),
      }));
      res.setHeader("Content-Type", "application/json");
      const query = new URL(req.url, server.url).searchParams;
      const size = Number(query.get("per_page"));
      const start = (Number(query.get("page")) - 1) * size;
      res.end(JSON.stringify(listing.slice(start, start + size)));
      return;
    }
    const match = /^\/assets\/([^/]+)\/(.+)$/.exec(req.url);
    if (match) {
      if (state.failAssets) {
        res.statusCode = 502;
        res.end("bad gateway");
        return;
      }
      if (state.redirectTo) {
        res.statusCode = 302;
        res.setHeader("Location", `${state.redirectTo}${req.url}`);
        res.end();
        return;
      }
      const release = state.releases.find((r) => r.tag === match[1]);
      res.end(release.assets[match[2]]);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  return { server, seen, state };
}

// The Admin API of Node-RED, version 2: GET and POST /flows with the revision,
// which is the hash of the flows, and GET /nodes.
async function fakeAdmin(initialFlows, modules = []) {
  const state = {
    flows: initialFlows,
    deploys: [],
    refuseWith: null,
    drop: false,
    modules,
    types: ["debug", "inject", "function"],
  };
  const rev = () =>
    crypto
      .createHash("sha256")
      .update(JSON.stringify(state.flows))
      .digest("hex");
  const server = await listen(async (req, res) => {
    if (req.url === "/flows" && req.method === "GET") {
      if (state.beforeRead) state.beforeRead();
      const answer = JSON.stringify({ flows: state.flows, rev: rev() });
      if (state.afterRead) state.afterRead();
      res.end(answer);
      return;
    }
    if (req.url === "/flows" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString("utf8"));
      state.deploys.push({ body, headers: req.headers });
      if (state.beforeDeploy) state.beforeDeploy();
      if (state.drop) {
        req.socket.destroy();
        return;
      }
      if (body.rev !== undefined && body.rev !== rev()) {
        res.statusCode = 409;
        res.end('{"code":"version_mismatch"}');
        return;
      }
      if (state.refuseWith) {
        res.statusCode = state.refuseWith;
        res.end('{"error":"invalid"}');
        return;
      }
      state.flows = body.flows;
      if (state.start) state.start(body.flows);
      if (state.trickle) {
        const drip = setInterval(() => res.write(" "), 50);
        res.on("close", () => clearInterval(drip));
        return;
      }
      res.end(JSON.stringify({ rev: rev() }));
      return;
    }
    if (req.url === "/nodes" && req.method === "GET") {
      res.end(
        JSON.stringify(
          [
            { module: "node-red", version: "4.1.18", types: state.types },
          ].concat(
            state.modules.map(([module, version]) => ({ module, version })),
          ),
        ),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  return { server, state };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "delivery-"));
}

async function waitFor(predicate, timeoutMs = 10000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
}

module.exports = {
  tar,
  tarEntry,
  keyPair,
  flows,
  pack,
  sign,
  fakeGithub,
  fakeAdmin,
  tempDir,
  waitFor,
  listen,
};
