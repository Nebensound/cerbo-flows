// The watchdog of one deploy. The delivery flow starts it as a process of its
// own before it applies new flows, so that it outlives the flows it replaces.
// At the deadline it reads the state: when the new flows have confirmed the
// deploy, it ends; otherwise it refuses the version and puts back the flows
// that ran before. What it replaces is kept in replaced-flows.json, in case
// somebody had changed it on the device meanwhile.
//
// node watchdog.js <state dir> <version> <deadline in ms since 1970> <admin url> <seconds to keep trying>

"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

const [stateDir, version, deadlineText, adminUrl, trySeconds] =
  process.argv.slice(2);
const deadline = Number(deadlineText);
const stateFile = path.join(stateDir, "state.json");
const previousFile = path.join(stateDir, "previous-flows.json");
const replacedFile = path.join(stateDir, "replaced-flows.json");

// Flows that bring Node-RED down may leave its Admin API only a second between
// two starts, so the pause between attempts is shorter than that.
const RETRY_MS = 500;

// How long one request may take in all. Two of them stay below the time the
// delivery flow leaves a watchdog after its last attempt.
const REQUEST_MS = 2 * 60 * 1000;

function loadState() {
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}

function saveState(state) {
  const temporary = `${stateFile}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.renameSync(temporary, stateFile);
}

const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// One request to /flows of the Admin API. Resolves with the body of an answer
// that says it went well and throws otherwise.
function flows(method, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${adminUrl.replace(/\/$/, "")}/flows`);
    const client = target.protocol === "http:" ? http : https;
    const headers = { "Node-RED-API-Version": "v2" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(body);
      // Only the nodes that differ restart, as with the deploy it undoes.
      headers["Node-RED-Deployment-Type"] = "nodes";
    }
    if (process.env.DELIVERY_ADMIN_TOKEN) {
      headers.Authorization = `Bearer ${process.env.DELIVERY_ADMIN_TOKEN}`;
    }
    const req = client.request(
      target,
      {
        method,
        headers,
        rejectUnauthorized: process.env.DELIVERY_ADMIN_INSECURE !== "1",
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("aborted", () => reject(new Error("the answer broke off")));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode <= 299)
            resolve(Buffer.concat(chunks).toString("utf8"));
          else reject(new Error(`Node-RED answered ${res.statusCode}`));
        });
      },
    );
    const limit = setTimeout(
      () => req.destroy(new Error("timeout")),
      REQUEST_MS,
    );
    req.on("close", () => clearTimeout(limit));
    req.on("error", reject);
    req.end(body);
  });
}

// The flows before, with the list of modules the running `global-config` has:
// any change of that node restarts every flow. The delivery flow does the same
// (`keepModuleList` in core.js); this process runs from one file, without it.
function flowsBefore(running) {
  return JSON.parse(fs.readFileSync(previousFile, "utf8")).map((node) => {
    const own =
      node.type === "global-config" &&
      running.find((other) => other.id === node.id && other.type === node.type);
    return own ? { ...node, modules: own.modules } : node;
  });
}

// What was last written as the replaced flows.
let kept = null;

// One attempt to put the flows before back. Returns false when this deploy is
// no longer the watchdog's. The revision makes Node-RED refuse the attempt when
// somebody deployed since the flows were read, so that what they changed is
// read and kept by the next one.
async function putBack() {
  const running = JSON.parse(await flows("GET"));
  if (!stateOfMine()) return false;
  const previous = flowsBefore(running.flows);
  // Already back: the answer to an attempt before got lost. What that one
  // replaced stays kept.
  if (JSON.stringify(running.flows) === JSON.stringify(previous)) return true;
  // Written once for the same flows: the storage of the device wears out.
  const replaced = `${JSON.stringify(running.flows)}\n`;
  if (replaced !== kept) {
    fs.writeFileSync(replacedFile, replaced, { mode: 0o600 });
    kept = replaced;
  }
  await flows("POST", JSON.stringify({ flows: previous, rev: running.rev }));
  return true;
}

// The state while the deploy this watchdog guards still waits, or null. The
// deadline tells it from a later attempt at the same version.
function stateOfMine() {
  const state = loadState();
  const { pending } = state;
  return pending && pending.version === version && pending.deadline === deadline
    ? state
    : null;
}

// Ends the deploy with what became of it, which lets the next one start.
function finish(result, message) {
  const state = stateOfMine();
  if (!state) return;
  state.pending = null;
  state.lastResult = {
    result,
    version,
    message,
    at: new Date().toISOString(),
  };
  saveState(state);
}

async function main() {
  await pause(Math.max(0, deadline - Date.now()));
  const state = stateOfMine();
  if (!state) return;

  // The deploy stays pending until the flows before are back: no other one may
  // start meanwhile, and none may write over the flows to return to.
  const reason = "the new flows did not confirm in time";
  const giveUp = Date.now() + Number(trySeconds) * 1000;
  state.refused = { ...(state.refused || {}), [version]: reason };
  state.pending.rollbackUntil = giveUp;
  state.lastResult = {
    result: "rolling-back",
    version,
    message: `${reason}; returning to the flows before`,
    at: new Date().toISOString(),
  };
  saveState(state);

  // Flows that bring Node-RED down leave its Admin API only moments to answer,
  // so this keeps trying for a while.
  for (;;) {
    try {
      if (!(await putBack())) return;
    } catch (error) {
      if (Date.now() + RETRY_MS < giveUp) {
        await pause(RETRY_MS);
        continue;
      }
      finish(
        "rollback-failed",
        `the flows before could not be put back: ${error.message}`,
      );
      process.exitCode = 1;
      return;
    }
    finish("rolled-back", `${reason}; the flows before run again`);
    return;
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
