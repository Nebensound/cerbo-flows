// The watchdog of one deploy. The delivery flow starts it as a process of its
// own before it applies new flows, so that it outlives the flows it replaces.
// At the deadline it reads the state: when the new flows have confirmed the
// deploy, it ends; otherwise it refuses the version and puts back the flows
// that ran before.
//
// node watchdog.js <state dir> <version> <deadline in ms since 1970> <admin url>

"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

const [stateDir, version, deadlineText, adminUrl] = process.argv.slice(2);
const deadline = Number(deadlineText);
const stateFile = path.join(stateDir, "state.json");
const previousFile = path.join(stateDir, "previous-flows.json");

function loadState() {
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}

function saveState(state) {
  const temporary = `${stateFile}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(temporary, stateFile);
}

function deploy(body) {
  return new Promise((resolve, reject) => {
    const target = new URL(`${adminUrl.replace(/\/$/, "")}/flows`);
    const client = target.protocol === "http:" ? http : https;
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      "Node-RED-API-Version": "v1",
      "Node-RED-Deployment-Type": "full",
    };
    if (process.env.DELIVERY_ADMIN_TOKEN) {
      headers.Authorization = `Bearer ${process.env.DELIVERY_ADMIN_TOKEN}`;
    }
    const req = client.request(
      target,
      {
        method: "POST",
        headers,
        rejectUnauthorized: process.env.DELIVERY_ADMIN_INSECURE !== "1",
        timeout: 120000,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body);
  });
}

async function main() {
  await new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, deadline - Date.now()));
  });
  const state = loadState();
  if (!state.pending || state.pending.version !== version) return;

  const reason = "the new flows did not confirm in time";
  state.refused = { ...(state.refused || {}), [version]: reason };
  state.pending = null;
  state.lastResult = {
    result: "rolled-back",
    version,
    message: `${reason}; returning to the flows before`,
    at: new Date().toISOString(),
  };
  saveState(state);

  let outcome;
  try {
    const status = await deploy(fs.readFileSync(previousFile, "utf8"));
    outcome =
      status >= 200 && status <= 299 ? null : `Node-RED answered ${status}`;
  } catch (error) {
    outcome = error.message;
  }
  if (outcome) {
    const failed = loadState();
    failed.lastResult = {
      result: "rollback-failed",
      version,
      message: `the flows before could not be put back: ${outcome}`,
      at: new Date().toISOString(),
    };
    saveState(failed);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
