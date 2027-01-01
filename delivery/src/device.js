// The input and output of the delivery flow: it asks GitHub for the releases of
// the unit, fetches and verifies a package, and applies its flows through the
// Admin API of Node-RED, with a watchdog that returns to the flows before when
// the new ones do not confirm. The modules it needs are passed in, so that the
// same code runs in a function node and in the tests.

"use strict";

const core = require("./core.js");

const MAX_REDIRECTS = 5;

// How long after the deadline a deploy is left to the watchdog.
const WATCHDOG_GRACE_MS = 2 * 60 * 1000;

// How long before the deadline a deploy can last be confirmed here, so that the
// confirmation is written before the watchdog reads the state.
const CONFIRM_MARGIN_MS = 5 * 1000;

// How long after its last attempt a watchdog that puts the flows back may still
// wait for answers of Node-RED.
const ROLLBACK_GRACE_MS = 5 * 60 * 1000;

const RELEASES_PER_PAGE = 100;

// How much an answer may hold: it is kept in memory, which Node-RED shares with
// everything else on the device, and an asset is not verified before.
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
const MAX_SIGNATURE_BYTES = 1024;

// How much a package may hold once it is unpacked.
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;

// Takes the state folder for one run: two runs at once, also of two instances
// of the subflow, would write over each other's state. Returns what gives it
// back, or null while another run holds it. The mark sits on an object all
// function nodes of this Node-RED share, so it ends with the process.
function claim(http, stateDir) {
  const key = Symbol.for("nebensound.cerbo-delivery.busy");
  const shared = http.Server;
  if (!shared[key]) shared[key] = new Set();
  const busy = shared[key];
  if (busy.has(stateDir)) return null;
  busy.add(stateDir);
  return () => busy.delete(stateDir);
}

// The one path of the state folder, which is created when it is missing. Two
// spellings of it, or a link to it, must not pass for two folders.
function realStateDir(fs, stateDir) {
  fs.mkdirSync(stateDir, { recursive: true });
  return fs.realpathSync(stateDir);
}

function createDevice(modules, settings, { watchdogSource } = {}) {
  const { fs, path, zlib, crypto, child_process: childProcess } = modules;
  // A function node runs in a context of its own without the globals of
  // Node.js, so URL comes in with the modules as well.
  const { URL } = modules.url;
  const stateFile = path.join(settings.stateDir, "state.json");
  const previousFile = path.join(settings.stateDir, "previous-flows.json");
  const deliveredFile = path.join(settings.stateDir, "delivered-flows.json");
  const watchdogFile = path.join(settings.stateDir, "watchdog.js");

  // One HTTP request, following redirects. The Authorization header is not
  // sent on to another origin: GitHub redirects an asset to storage that must
  // not see the token.
  function request(url, options = {}, redirects = 0) {
    // One time limit for the request and all it is redirected to.
    const endsAt =
      options.endsAt ||
      Date.now() + (options.limitSeconds || settings.requestSeconds) * 1000;
    return new Promise((resolve, reject) => {
      const target = new URL(url);
      const client = target.protocol === "http:" ? modules.http : modules.https;
      const headers = {
        "User-Agent": "nebensound-cerbo-delivery",
        ...(options.headers || {}),
      };
      const body =
        options.body === undefined ? null : Buffer.from(options.body);
      if (body) headers["Content-Length"] = body.length;
      const req = client.request(
        target,
        {
          method: options.method || "GET",
          headers,
          rejectUnauthorized: !options.insecure,
          timeout: options.timeoutMs || 60000,
        },
        (res) => {
          const chunks = [];
          const maxBytes = options.maxBytes || MAX_ANSWER_BYTES;
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size <= maxBytes) {
              chunks.push(chunk);
              return;
            }
            chunks.length = 0;
            reject(
              new Error(
                `${target.origin} sends more than the ${maxBytes} bytes allowed`,
              ),
            );
            req.destroy();
          });
          res.on("error", reject);
          res.on("aborted", () =>
            reject(new Error(`the answer of ${target.origin} broke off`)),
          );
          res.on("end", () => {
            const location = res.headers.location;
            if (
              [301, 302, 303, 307, 308].includes(res.statusCode) &&
              location
            ) {
              if (redirects >= MAX_REDIRECTS) {
                reject(new Error(`too many redirects from ${url}`));
                return;
              }
              // Thrown in this callback, an error would end Node-RED.
              let next;
              try {
                next = new URL(location, target);
              } catch {
                reject(
                  new Error(`${target.origin} redirects to no valid address`),
                );
                return;
              }
              const nextHeaders = { ...(options.headers || {}) };
              if (next.origin !== target.origin)
                delete nextHeaders.Authorization;
              resolve(
                request(
                  next.href,
                  { ...options, headers: nextHeaders, endsAt },
                  redirects + 1,
                ),
              );
              return;
            }
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
        },
      );
      // `timeout` counts silence only; an answer that trickles in ends here.
      // The timers of the sandbox would not do: Node-RED clears them when the
      // node stops, and the run would hold the state folder on.
      const limit = modules.timers.setTimeout(
        () => req.destroy(new Error(`${target.origin} took too long`)),
        Math.max(0, endsAt - Date.now()),
      );
      req.on("close", () => modules.timers.clearTimeout(limit));
      req.on("timeout", () =>
        req.destroy(new Error(`timeout on ${target.origin}`)),
      );
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }

  function github(url, accept, maxBytes) {
    const headers = { Accept: accept, "X-GitHub-Api-Version": "2022-11-28" };
    if (settings.token) headers.Authorization = `Bearer ${settings.token}`;
    return request(url, { headers, maxBytes });
  }

  function admin(route, options = {}) {
    const headers = {
      "Node-RED-API-Version": "v2",
      ...(options.headers || {}),
    };
    if (settings.adminToken)
      headers.Authorization = `Bearer ${settings.adminToken}`;
    return request(`${settings.adminUrl.replace(/\/$/, "")}${route}`, {
      ...options,
      headers,
      insecure: settings.adminInsecure,
      limitSeconds: settings.adminRequestSeconds,
    });
  }

  // What GitHub means when it does not let the device read. It answers 404, not
  // 403, for a private repository the token does not reach.
  function expectGithub(response, what) {
    const { status } = response;
    if (status === 401) {
      throw new Error(
        settings.token
          ? "GitHub does not accept the token of this device (401): it is wrong, expired or revoked. Put a new one into config.json."
          : "GitHub asks for a token (401) and this device has none in config.json.",
      );
    }
    if (
      (status === 403 || status === 429) &&
      (response.headers["retry-after"] ||
        response.headers["x-ratelimit-remaining"] === "0")
    ) {
      throw new Error(
        `GitHub allows no more requests for now (${status}); the next check tries again`,
      );
    }
    if (status === 403 || status === 404) {
      throw new Error(
        `GitHub does not show ${what} to this device (${status}): ${
          settings.token
            ? "the token does not reach"
            : "without a token the device cannot read"
        } ${settings.repository}, or the repository does not exist`,
      );
    }
    return expectOk(response, what);
  }

  function expectOk(response, what) {
    if (response.status < 200 || response.status > 299) {
      const text = response.body.toString("utf8").slice(0, 200);
      throw new Error(`${what} answered ${response.status}: ${text}`);
    }
    return response;
  }

  function loadState() {
    try {
      return JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT")
        return { current: null, pending: null, refused: {} };
      throw error;
    }
  }

  function writeAtomic(file, text) {
    fs.mkdirSync(settings.stateDir, { recursive: true });
    const temporary = `${file}.tmp`;
    // The flows hold the values of the device, so only its own user reads them.
    fs.writeFileSync(temporary, text, { mode: 0o600 });
    fs.renameSync(temporary, file);
  }

  function saveState(state) {
    writeAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  function readDelivered(file = deliveredFile) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  async function runningFlows() {
    const answer = JSON.parse(
      expectOk(await admin("/flows"), "GET /flows").body.toString("utf8"),
    );
    if (!answer || !Array.isArray(answer.flows) || !answer.rev)
      throw new Error("GET /flows did not return flows with their revision");
    return answer;
  }

  // The version of a module in the user directory of Node-RED. One that its
  // package.json does not name came with another module; Node-RED does not give
  // it to a function node and would install it with npm instead.
  function installedVersion(module) {
    const read = (...names) =>
      JSON.parse(
        fs.readFileSync(
          path.join(settings.userDir, ...names, "package.json"),
          "utf8",
        ),
      );
    try {
      const { dependencies } = read();
      if (!Object.prototype.hasOwnProperty.call(dependencies, module))
        return null;
      return read("node_modules", module).version || null;
    } catch {
      return null;
    }
  }

  // Why nothing may be deployed right now, or null. The installation names an
  // address that answers JSON and the field of it that is true while it must
  // not be disturbed. An address that gives no answer holds the deploy as well.
  async function holdReason() {
    if (!settings.holdUrl) return null;
    try {
      const response = expectOk(
        await request(settings.holdUrl, {
          insecure: settings.adminInsecure,
          timeoutMs: 10000,
        }),
        "HOLD_URL",
      );
      const value = JSON.parse(response.body.toString("utf8"))[
        settings.holdField
      ];
      if (value === false) return null;
      return value === true
        ? `the installation is busy (${settings.holdField})`
        : `HOLD_URL gives no true or false in "${settings.holdField}"`;
    } catch (error) {
      return `HOLD_URL gives no answer: ${error.message}`;
    }
  }

  function finish(state, outcome) {
    const result = { ...outcome, at: new Date(settings.now()).toISOString() };
    state.lastResult = result;
    saveState(state);
    return result;
  }

  // Fetches, verifies and unpacks the package of a release. Throws with the
  // reason when anything about it is wrong.
  async function fetchPackage(release) {
    if (!release.archive || !release.signature) {
      const names = core.assetNames(settings.unit, release.version.text);
      // Assets can still be attached to a release, so this is not a refusal.
      throw new Error(
        `release ${release.tag} lacks ${names.archive} or ${names.signature}`,
      );
    }
    const keys = core.parsePublicKeys(settings.publicKeys, crypto);
    const archive = expectGithub(
      await github(release.archive.url, "application/octet-stream"),
      `the asset ${release.archive.name}`,
    ).body;
    const signature = expectGithub(
      await github(
        release.signature.url,
        "application/octet-stream",
        MAX_SIGNATURE_BYTES,
      ),
      `the asset ${release.signature.name}`,
    ).body;
    // From here on a failure lies in the release itself, which stays as it
    // is: the version is refused and not fetched again.
    try {
      if (!core.verifySignature(archive, signature, keys, crypto)) {
        throw new Error(
          `the signature of ${release.tag} does not verify; the package is not applied`,
        );
      }
      const files = core.readTar(
        zlib.gunzipSync(archive, { maxOutputLength: MAX_PACKAGE_BYTES }),
      );
      const manifest = core.readManifest(files, {
        unit: settings.unit,
        version: release.version.text,
      });
      const flows = core.readFlows(files);
      core.refuseRedacted(flows);
      return { manifest, flows };
    } catch (error) {
      error.refuse = true;
      throw error;
    }
  }

  // Takes the flows of a release as the ones this device was brought to.
  function settle(state, { version, tag, commit, at }) {
    state.current = {
      version,
      tag,
      commit,
      appliedAt: new Date(at).toISOString(),
    };
    state.pending = null;
    state.replace = null;
  }

  async function apply(
    state,
    release,
    { delivered: packaged, running },
    isRunning,
  ) {
    writeAtomic(previousFile, `${JSON.stringify(running.flows)}\n`);

    const requestedAt = settings.now();
    const deadline = requestedAt + settings.confirmSeconds * 1000;
    const id = String(requestedAt);
    const delivered = {
      ...packaged,
      flows: core.nameDeploy(packaged.flows, id),
    };
    state.pending = {
      id,
      version: release.version.text,
      tag: release.tag,
      commit: delivered.manifest.commit,
      requestedAt,
      deadline,
    };
    state.lastResult = {
      result: "applying",
      version: release.version.text,
      at: new Date(requestedAt).toISOString(),
    };
    writeAtomic(
      `${deliveredFile}.pending`,
      `${JSON.stringify(delivered.flows)}\n`,
    );
    saveState(state);

    writeAtomic(watchdogFile, watchdogSource);
    const watchdog = childProcess.spawn(
      settings.nodeBinary,
      [
        watchdogFile,
        settings.stateDir,
        release.version.text,
        String(deadline),
        settings.adminUrl,
        String(settings.rollbackSeconds),
      ],
      {
        detached: true,
        stdio: "ignore",
        env: {
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          DELIVERY_ADMIN_TOKEN: settings.adminToken || "",
          DELIVERY_ADMIN_INSECURE: settings.adminInsecure ? "1" : "",
        },
      },
    );
    try {
      await new Promise((resolve, reject) => {
        watchdog.once("spawn", resolve);
        watchdog.once("error", reject);
      });
    } catch (error) {
      state.pending = null;
      return finish(state, {
        result: "error",
        version: release.version.text,
        message: `the watchdog did not start: ${error.message}`,
      });
    }
    watchdog.unref();
    if (!isRunning()) {
      state.pending = null;
      return finish(again(state), {
        result: "waiting",
        version: release.version.text,
        message: "this subflow was stopped before the deploy",
      });
    }

    // From here on the running flows, this one among them, may be stopped at
    // any moment. Unless Node-RED refuses the flows, this instance leaves the
    // state alone: a later run confirms, or the watchdog returns to the flows
    // before. That holds for a request without an answer too, since nobody
    // knows what became of it.
    //
    // `nodes` restarts the changed nodes only, and the revision makes Node-RED
    // refuse the deploy when somebody deployed since the flows were read.
    let response;
    try {
      response = await admin("/flows", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Node-RED-Deployment-Type": "nodes",
        },
        body: JSON.stringify({ flows: delivered.flows, rev: running.rev }),
      });
    } catch (error) {
      return {
        result: "applied",
        version: release.version.text,
        message: `Node-RED gave no answer to the deploy (${error.message}); waiting for what became of it`,
      };
    }
    if (response.status < 400 || response.status > 499) {
      return {
        result: "applied",
        version: release.version.text,
        message: `Node-RED answered ${response.status}; waiting for the new flows to confirm`,
      };
    }
    const fresh = loadState();
    fresh.pending = null;
    if (response.status === 409) {
      return finish(again(fresh), {
        result: "waiting",
        version: release.version.text,
        message: "somebody deployed in the editor at the same moment",
      });
    }
    const reason = `Node-RED refused the flows with ${response.status}`;
    // A refused login says nothing about the release.
    if (response.status === 401 || response.status === 403) {
      return finish(fresh, {
        result: "error",
        version: release.version.text,
        message: reason,
      });
    }
    fresh.refused = { ...fresh.refused, [release.version.text]: reason };
    return finish(fresh, {
      result: "refused",
      version: release.version.text,
      message: reason,
    });
  }

  // Lets the next minute look again instead of the next interval.
  function again(state) {
    state.lastCheck = null;
    return state;
  }

  // What became of a deploy that waits. The new flows are confirmed by an
  // instance that came with them, once it has run for a while: Node-RED answers
  // a deploy before it starts the nodes, so neither its answer nor the flows it
  // returns show that they run. An instance that came up with a restart of
  // Node-RED counts from that restart, so flows that bring Node-RED down again
  // and again never confirm.
  async function confirm(state, { startedAt, deployId, isRunning }) {
    const { pending } = state;
    const ranFor = settings.now() - Math.max(pending.requestedAt, startedAt);
    const waiting = {
      result: "waiting",
      version: pending.version,
      message: "a deploy is waiting for confirmation",
    };
    if (pending.rollbackUntil) {
      waiting.message = "the watchdog is putting the flows before back";
      if (settings.now() < pending.rollbackUntil + ROLLBACK_GRACE_MS)
        return waiting;
      state.pending = null;
      return finish(state, {
        result: "rollback-failed",
        version: pending.version,
        message:
          "the watchdog ended before it had put the flows before back; they are in previous-flows.json",
        told: true,
      });
    }
    // At the deadline the watchdog decides, and the two must not both. A deploy
    // that still waits well after it has lost its watchdog to a restart of the
    // device, and is judged here.
    const watchdogDecides = () => {
      const late = settings.now() - pending.deadline;
      return late >= -CONFIRM_MARGIN_MS && late < WATCHDOG_GRACE_MS;
    };
    if (watchdogDecides()) return waiting;
    if (ranFor < settings.settleSeconds * 1000) return waiting;
    const running = await runningFlows();
    // The answer may have taken until the watchdog's turn or past it, or this
    // instance was stopped meanwhile and the one after it has to run for a
    // while itself. From here to the end of the confirmation nothing waits any
    // more.
    const { pending: still } = loadState();
    if (
      watchdogDecides() ||
      !isRunning() ||
      !still ||
      still.id !== pending.id ||
      still.rollbackUntil
    )
      return waiting;
    // This holds for an instance of the deploy too: somebody may have put other
    // flows in its place while it waited for the answer.
    if (!core.holdsDeploy(running.flows, pending.id)) {
      state.pending = null;
      return finish(state, {
        result: "error",
        version: pending.version,
        message: "the flows of the deploy are not on the device",
      });
    }
    if (deployId !== pending.id) {
      waiting.message = "the new flows are on the device and did not start";
      if (settings.now() < pending.deadline) return waiting;
      // The watchdog, which should have returned to the flows before, is gone.
      state.pending = null;
      state.refused[pending.version] = waiting.message;
      return finish(state, {
        result: "rollback-failed",
        version: pending.version,
        message: `${waiting.message}, and the watchdog is gone; the flows before are in previous-flows.json`,
        told: true,
      });
    }
    if (fs.existsSync(`${deliveredFile}.pending`))
      fs.renameSync(`${deliveredFile}.pending`, deliveredFile);
    settle(state, { ...pending, at: pending.requestedAt });
    return finish(state, { result: "confirmed", version: pending.version });
  }

  // Every release of the repository. Its units share the list, so the newest
  // release of this one can stand on any page of it.
  async function allReleases() {
    const releases = [];
    for (let page = 1; ; page += 1) {
      const listing = expectGithub(
        await github(
          `${settings.apiUrl.replace(/\/$/, "")}/repos/${settings.repository}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`,
          "application/vnd.github+json",
        ),
        "the list of releases",
      );
      const entries = JSON.parse(listing.body.toString("utf8"));
      if (!Array.isArray(entries))
        throw new Error("GitHub did not return a list of releases");
      releases.push(...entries);
      if (entries.length < RELEASES_PER_PAGE) return releases;
    }
  }

  // One run: see what became of a deploy, then look for a newer release when
  // the interval has passed or the run is forced. `replace` allows the next
  // release to undo changes made on the device.
  async function check({
    force = false,
    replace = false,
    startedAt,
    deployId,
    isRunning = () => true,
  }) {
    // Keys that do not read stop a confirmation as well: a deploy that left the
    // device unable to verify a package is undone by the watchdog.
    core.parsePublicKeys(settings.publicKeys, crypto);
    const state = loadState();
    state.refused = state.refused || {};
    if (state.pending) {
      const outcome = await confirm(state, { startedAt, deployId, isRunning });
      // The state belongs to the watchdog as well, and a permission to replace
      // was given for what was known then, so neither is kept for later.
      if ((force || replace) && outcome.result === "waiting")
        outcome.message += "; send the message again when it is done";
      return outcome;
    }

    // The watchdog has no output of its own, so what it did is told here, once.
    const last = state.lastResult;
    if (
      last &&
      !last.told &&
      ["rolled-back", "rollback-failed"].includes(last.result)
    ) {
      const result = { ...last };
      last.told = true;
      // A check somebody asked for follows with the next minute, with the
      // permission to replace that came with it.
      if (force || replace) again(state);
      if (replace) state.replaceNext = true;
      saveState(state);
      return result;
    }

    const interval = settings.intervalMinutes * 60 * 1000;
    if (
      !force &&
      !replace &&
      state.lastCheck &&
      settings.now() - state.lastCheck < interval
    )
      return null;
    state.lastCheck = settings.now();

    const current = state.current ? state.current.version : null;
    let release = null;
    let step;
    try {
      release = core.selectRelease(await allReleases(), {
        unit: settings.unit,
        channel: settings.channel,
        current,
        refused: state.refused,
      });
      if ((replace || state.replaceNext) && release)
        state.replace = release.version.text;
      delete state.replaceNext;
      step = release
        ? await prepare(state, release, isRunning)
        : { outcome: await compareWithDelivered(current) };
    } catch (error) {
      if (!isRunning()) return null;
      const version = release ? release.version.text : current;
      if (error.refuse) state.refused[version] = error.message;
      return finish(state, {
        result: error.refuse ? "refused" : "error",
        version,
        message: error.message,
      });
    }
    // Stopped meanwhile, this run ends with nothing done: the instance after it
    // may have other settings, and looks for itself.
    if (step.stopped || !isRunning()) return null;
    if (step.outcome) return finish(state, step.outcome);
    return apply(state, release, step, isRunning);
  }

  // Without a newer release: whether the device still runs what was delivered.
  async function compareWithDelivered(version) {
    const delivered = readDelivered();
    if (!delivered) return { result: "up-to-date", version };
    const { flows } = await runningFlows();
    const changed = core.differingNodes(flows, delivered);
    if (changed.length === 0) return { result: "up-to-date", version };
    return {
      result: "changed-on-device",
      version,
      changed: changed.length,
      message: `changed on the device since the delivery: ${core.describeNodes(changed, flows, delivered)}`,
    };
  }

  // Everything before the deploy. Returns the flows to deploy, or the outcome
  // that ends the run here, or that this instance was stopped.
  async function prepare(state, release, isRunning) {
    const version = release.version.text;
    const outcome = (result, message, more = {}) => ({
      outcome: { result, version, message, ...more },
    });
    const applying = settings.mode === "apply";
    const hold = async () => {
      const reason = applying ? await holdReason() : null;
      if (reason) again(state);
      return reason;
    };
    let reason = await hold();
    if (reason) return outcome("waiting", reason);

    const delivered = await fetchPackage(release);
    const nodes = JSON.parse(
      expectOk(
        await admin("/nodes", { headers: { Accept: "application/json" } }),
        "GET /nodes",
      ).body.toString("utf8"),
    );
    // What is missing can be put on the device, which lets the same release
    // through, so the version is not refused.
    const modulesCheck = core.checkModules(
      delivered.manifest.modules,
      nodes,
      installedVersion,
    );
    if (modulesCheck.missing.length > 0) {
      return outcome(
        "blocked",
        `modules missing on the device: ${modulesCheck.missing.join(", ")}`,
      );
    }
    const types = core.missingTypes(delivered.flows, nodes);
    if (types.length > 0) {
      return outcome(
        "blocked",
        `node types missing on the device: ${types.join(", ")}`,
      );
    }
    const filled = core.fillDeviceValues(delivered.flows, settings.values);
    if (filled.missing.length > 0) {
      return outcome(
        "blocked",
        `values missing in config.json: ${filled.missing.join(", ")}`,
      );
    }

    const running = await runningFlows();
    if (!isRunning()) return { stopped: true };
    const flows = core.keepModuleList(filled.flows, running.flows);
    const { differing } = modulesCheck;
    if (core.differingNodes(running.flows, flows).length === 0) {
      if (!applying)
        return outcome("available", "the device runs these flows already");
      writeAtomic(deliveredFile, `${JSON.stringify(flows)}\n`);
      settle(state, {
        version,
        tag: release.tag,
        commit: delivered.manifest.commit,
        at: settings.now(),
      });
      return outcome("confirmed", "the device ran these flows already");
    }

    const base = readDelivered();
    const undone = core.undoneChanges(running.flows, base, flows);
    if (undone.length > 0 && state.replace !== version) {
      const what = core.describeNodes(undone, running.flows, flows);
      return outcome(
        "changed-on-device",
        base
          ? `${version} would undo changes made on the device: ${what}. Bring them into the repository, or send "replace".`
          : `nothing was delivered to this device yet, and ${version} differs from what it runs: ${what}. Send "replace" to take the release.`,
        { changed: undone.length, differing },
      );
    }
    if (!applying) {
      return outcome(
        "available",
        `verified, not applied (mode ${settings.mode})`,
        { differing },
      );
    }
    reason = await hold();
    if (reason) return outcome("waiting", reason);
    return { delivered: { ...delivered, flows }, running };
  }

  return { check, request, loadState };
}

// The file on the device that holds what the device alone knows: the token it
// fetches with, the public keys it verifies with and the values that stand in
// the released flows by name only. It is written once when
// the device is enrolled and is never part of a package, so a deploy cannot
// take it away, whatever the identifiers of the new flows.
function readConfig(fs, path, stateDir) {
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(stateDir, "config.json"), "utf8"),
    );
    return config && typeof config === "object" && !Array.isArray(config)
      ? config
      : {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(
      `config.json in ${stateDir} cannot be read: ${error.message}`,
    );
  }
}

const CONFIG_KEYS = {
  GITHUB_TOKEN: "githubToken",
  PUBLIC_KEYS: "publicKeys",
  ADMIN_TOKEN: "adminToken",
};

// The settings of the delivery flow from the properties of its subflow, with
// their defaults. A property left empty is taken from the device's
// config.json where that file has it.
function readSettings(get, now, readConfigOf) {
  const userDir = String(get("USER_DIR") || "/data/home/nodered/.node-red");
  const stateDir = get("STATE_DIR") || `${userDir}/delivery`;
  const config = readConfigOf ? readConfigOf(String(stateDir)) : {};
  const text = (name, fallback) => {
    let value = get(name);
    if (
      (value === undefined || value === null || value === "") &&
      CONFIG_KEYS[name]
    ) {
      value = config[CONFIG_KEYS[name]];
      if (Array.isArray(value)) value = value.join(",");
    }
    return value === undefined || value === null || value === ""
      ? fallback
      : String(value);
  };
  const number = (name, fallback) => {
    const value = Number(text(name, fallback));
    if (!Number.isFinite(value) || value <= 0)
      throw new Error(`${name} must be a positive number`);
    return value;
  };
  const settings = {
    repository: text("REPOSITORY", ""),
    unit: text("UNIT", ""),
    channel: text("CHANNEL", "stable"),
    mode: text("MODE", "check"),
    publicKeys: text("PUBLIC_KEYS", ""),
    token: text("GITHUB_TOKEN", ""),
    apiUrl: text("API_URL", "https://api.github.com"),
    adminUrl: text("ADMIN_URL", "https://localhost:1881"),
    adminToken: text("ADMIN_TOKEN", ""),
    adminInsecure: text("ADMIN_VERIFY_TLS", "false") !== "true",
    userDir,
    stateDir: String(stateDir),
    nodeBinary: text("NODE_BINARY", "node"),
    intervalMinutes: number("INTERVAL_MINUTES", "60"),
    confirmSeconds: number("CONFIRM_SECONDS", "300"),
    rollbackSeconds: 600,
    settleSeconds: 60,
    requestSeconds: 300,
    // A deploy holds the state folder until it is answered, and the instance
    // that comes with it needs what is left of the confirmation time.
    adminRequestSeconds: 60,
    holdUrl: text("HOLD_URL", ""),
    holdField: text("HOLD_FIELD", "running"),
    values: config.values || {},
    now,
  };
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(settings.repository)) {
    throw new Error("REPOSITORY must be owner/name");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(settings.unit))
    throw new Error("UNIT is not set");
  if (settings.mode !== "apply" && settings.mode !== "check") {
    throw new Error('MODE must be "apply" or "check"');
  }
  if (settings.channel !== "stable" && settings.channel !== "test") {
    throw new Error('CHANNEL must be "stable" or "test"');
  }
  // A run comes every minute and the new flows must run for one, counted anew
  // after a restart, so a shorter time would undo flows that are well.
  if (settings.confirmSeconds < 240)
    throw new Error("CONFIRM_SECONDS must be 240 or more");
  if (
    settings.values === null ||
    typeof settings.values !== "object" ||
    Array.isArray(settings.values)
  ) {
    throw new Error("values in config.json must be an object");
  }
  if (!settings.publicKeys) throw new Error("no public key is set");
  return settings;
}

module.exports = {
  claim,
  createDevice,
  readConfig,
  readSettings,
  realStateDir,
};
