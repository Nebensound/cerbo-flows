// The input and output of the delivery flow: it asks GitHub for the releases of
// the unit, fetches and verifies a package, and applies its flows through the
// Admin API of Node-RED, with a watchdog that returns to the flows before when
// the new ones do not confirm. The modules it needs are passed in, so that the
// same code runs in a function node and in the tests.

"use strict";

const core = require("./core.js");

const MAX_REDIRECTS = 5;

function createDevice(modules, settings, { watchdogSource } = {}) {
  const { fs, path, zlib, crypto, child_process: childProcess } = modules;
  // A function node runs in a context of its own without the globals of
  // Node.js, so URL comes in with the modules as well.
  const { URL } = modules.url;
  const stateFile = path.join(settings.stateDir, "state.json");
  const previousFile = path.join(settings.stateDir, "previous-flows.json");
  const watchdogFile = path.join(settings.stateDir, "watchdog.js");

  // One HTTP request, following redirects. The Authorization header is not
  // sent on to another origin: GitHub redirects an asset to storage that must
  // not see the token.
  function request(url, options = {}, redirects = 0) {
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
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", reject);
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
              const next = new URL(location, target);
              const nextHeaders = { ...(options.headers || {}) };
              if (next.origin !== target.origin)
                delete nextHeaders.Authorization;
              resolve(
                request(
                  next.href,
                  { ...options, headers: nextHeaders },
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
      req.on("timeout", () =>
        req.destroy(new Error(`timeout on ${target.origin}`)),
      );
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }

  function github(url, accept) {
    const headers = { Accept: accept, "X-GitHub-Api-Version": "2022-11-28" };
    if (settings.token) headers.Authorization = `Bearer ${settings.token}`;
    return request(url, { headers });
  }

  function admin(route, options = {}) {
    const headers = {
      "Node-RED-API-Version": "v1",
      ...(options.headers || {}),
    };
    if (settings.adminToken)
      headers.Authorization = `Bearer ${settings.adminToken}`;
    return request(`${settings.adminUrl.replace(/\/$/, "")}${route}`, {
      ...options,
      headers,
      insecure: settings.adminInsecure,
    });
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
    fs.writeFileSync(temporary, text);
    fs.renameSync(temporary, file);
  }

  function saveState(state) {
    writeAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`);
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
      const names = core.assetNames(release.tag);
      // Assets can still be attached to a release, so this is not a refusal.
      throw new Error(
        `release ${release.tag} lacks ${names.archive} or ${names.signature}`,
      );
    }
    const keys = core.parsePublicKeys(settings.publicKeys, crypto);
    const archive = expectOk(
      await github(release.archive.url, "application/octet-stream"),
      `the asset ${release.archive.name}`,
    ).body;
    const signature = expectOk(
      await github(release.signature.url, "application/octet-stream"),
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
      const files = core.readTar(zlib.gunzipSync(archive));
      const manifest = core.readManifest(files, {
        unit: settings.unit,
        version: release.version.text,
      });
      const flows = core.readFlows(files, manifest);
      return { manifest, flows };
    } catch (error) {
      error.refuse = true;
      throw error;
    }
  }

  async function apply(state, release, delivered) {
    const previous = expectOk(await admin("/flows"), "GET /flows");
    const previousFlows = JSON.parse(previous.body.toString("utf8"));
    if (!Array.isArray(previousFlows))
      throw new Error("GET /flows did not return an array");
    writeAtomic(previousFile, `${JSON.stringify(previousFlows)}\n`);

    const requestedAt = settings.now();
    const deadline = requestedAt + settings.confirmSeconds * 1000;
    state.pending = {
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
    await new Promise((resolve, reject) => {
      watchdog.once("spawn", resolve);
      watchdog.once("error", (error) =>
        reject(new Error(`the watchdog did not start: ${error.message}`)),
      );
    });
    watchdog.unref();

    // From here on the running flows, this one among them, may be stopped at
    // any moment. After a successful deploy this instance writes nothing more:
    // the new flows confirm, or the watchdog returns to these.
    const response = await admin("/flows", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Node-RED-Deployment-Type": "full",
      },
      body: JSON.stringify(delivered.flows),
    });
    if (response.status >= 200 && response.status <= 299) {
      return {
        result: "applied",
        version: release.version.text,
        message: "waiting for the new flows to confirm",
      };
    }
    const fresh = loadState();
    const reason = `Node-RED refused the flows with ${response.status}`;
    fresh.refused = { ...fresh.refused, [release.version.text]: reason };
    fresh.pending = null;
    return finish(fresh, {
      result: "refused",
      version: release.version.text,
      message: reason,
    });
  }

  // One run: confirm a deploy that started this instance, then look for a
  // newer release when the interval has passed or the run is forced.
  async function check({ force = false, startedAt }) {
    const state = loadState();
    state.refused = state.refused || {};

    if (state.pending && state.pending.requestedAt < startedAt) {
      const confirmed = state.pending;
      state.current = {
        version: confirmed.version,
        tag: confirmed.tag,
        commit: confirmed.commit,
        appliedAt: new Date(confirmed.requestedAt).toISOString(),
      };
      state.pending = null;
      return finish(state, { result: "confirmed", version: confirmed.version });
    }
    if (state.pending) {
      return {
        result: "waiting",
        version: state.pending.version,
        message: "a deploy is waiting for confirmation",
      };
    }

    const interval = settings.intervalMinutes * 60 * 1000;
    if (
      !force &&
      state.lastCheck &&
      settings.now() - state.lastCheck < interval
    )
      return null;
    state.lastCheck = settings.now();

    const current = state.current ? state.current.version : null;
    let release;
    try {
      const listing = expectOk(
        await github(
          `${settings.apiUrl.replace(/\/$/, "")}/repos/${settings.repository}/releases?per_page=100`,
          "application/vnd.github+json",
        ),
        "the list of releases",
      );
      release = core.selectRelease(JSON.parse(listing.body.toString("utf8")), {
        unit: settings.unit,
        channel: settings.channel,
        current,
        refused: state.refused,
      });
    } catch (error) {
      return finish(state, {
        result: "error",
        version: current,
        message: error.message,
      });
    }
    if (!release)
      return finish(state, { result: "up-to-date", version: current });

    let delivered;
    try {
      delivered = await fetchPackage(release);
      const nodes = expectOk(
        await admin("/nodes", { headers: { Accept: "application/json" } }),
        "GET /nodes",
      );
      const modulesCheck = core.checkModules(
        delivered.manifest.modules,
        JSON.parse(nodes.body.toString("utf8")),
      );
      if (modulesCheck.missing.length > 0) {
        // Installing the modules lets the same release through, so the
        // version is not refused.
        return finish(state, {
          result: "blocked",
          version: release.version.text,
          message: `modules missing on the device: ${modulesCheck.missing.join(", ")}`,
        });
      }
      delivered.differing = modulesCheck.differing;
    } catch (error) {
      if (!error.refuse) {
        return finish(state, {
          result: "error",
          version: release.version.text,
          message: error.message,
        });
      }
      state.refused[release.version.text] = error.message;
      return finish(state, {
        result: "refused",
        version: release.version.text,
        message: error.message,
      });
    }

    if (settings.mode !== "apply") {
      return finish(state, {
        result: "available",
        version: release.version.text,
        message: `verified, not applied (mode ${settings.mode})`,
        differing: delivered.differing,
      });
    }
    try {
      return await apply(state, release, delivered);
    } catch (error) {
      const fresh = loadState();
      fresh.pending = null;
      return finish(fresh, {
        result: "error",
        version: release.version.text,
        message: error.message,
      });
    }
  }

  return { check, request, loadState };
}

// The file on the device that holds what the device alone knows: the token it
// fetches with and the public keys it verifies with. It is written once when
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
  const stateDir = get("STATE_DIR") || "/data/home/nodered/.node-red/delivery";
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
    stateDir: String(stateDir),
    nodeBinary: text("NODE_BINARY", "node"),
    intervalMinutes: number("INTERVAL_MINUTES", "60"),
    confirmSeconds: number("CONFIRM_SECONDS", "300"),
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
  if (!settings.publicKeys) throw new Error("no public key is set");
  return settings;
}

module.exports = { createDevice, readSettings, readConfig };
