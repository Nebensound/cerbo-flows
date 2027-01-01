// The decisions of the delivery flow, without input or output: which release
// to take, whether a package verifies, what it holds and whether it may be
// applied. Everything here is a pure function, so that it can be tested
// outside Node-RED; the modules it needs are passed in.

"use strict";

// The type every delivered flow file must use, so that a package can never
// take away the flow that brings the next one. It is the subflow of this
// folder, under the fixed identifier the build gives it.
const DELIVERY_SUBFLOW_ID = "c3b0f10de11e0001";

// A version as the pipeline writes it: `X.Y.Z` or `X.Y.Z-pre.N`, three numbers
// without a leading zero, N from 1.
const NUMBER = "(0|[1-9][0-9]*)";
const VERSION = new RegExp(
  `^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-pre\\.([1-9][0-9]*))?$`,
);

function parseVersion(text) {
  const match = typeof text === "string" ? VERSION.exec(text) : null;
  if (!match) return null;
  return {
    text,
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === undefined ? null : Number(match[4]),
  };
}

// Negative when a is lower than b, positive when higher, 0 when equal. A
// pre-release is lower than the release of the same three numbers.
function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] - b.parts[i];
  }
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1;
  if (b.pre === null) return -1;
  return a.pre - b.pre;
}

// The version a tag gives the unit, or null when the tag is not a release of
// the unit. A unit's tags are `<unit>-vX.Y.Z` and `<unit>-vX.Y.Z-pre.N`.
function versionOfTag(tag, unit) {
  const prefix = `${unit}-v`;
  if (typeof tag !== "string" || !tag.startsWith(prefix)) return null;
  return parseVersion(tag.slice(prefix.length));
}

// The names of the two assets a release of the unit carries: the archive as the
// build `node-red` of the pipeline names it, and its signature beside it.
function assetNames(unit, version) {
  const archive = `${unit}-${version}.tar.gz`;
  return { archive, signature: `${archive}.sig` };
}

// The newest release of the unit that the channel may take and that is newer
// than what runs. `releases` is the list the GitHub API returns. `stable` takes
// full releases only; `test` takes pre-releases as well. A version the device
// refused before is passed over, so that a broken release is not tried again
// and again; a newer one is still taken.
function selectRelease(releases, { unit, channel, current, refused }) {
  if (channel !== "stable" && channel !== "test") {
    throw new Error(`unknown channel "${channel}"; use "stable" or "test"`);
  }
  const running = current ? parseVersion(current) : null;
  const passed = refused || {};
  let best = null;
  for (const release of releases) {
    if (!release || release.draft) continue;
    if (channel === "stable" && release.prerelease) continue;
    const version = versionOfTag(release.tag_name, unit);
    if (!version) continue;
    if (Object.prototype.hasOwnProperty.call(passed, version.text)) continue;
    if (running && compareVersions(version, running) <= 0) continue;
    if (best && compareVersions(version, best.version) <= 0) continue;
    const names = assetNames(unit, version.text);
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const archive = assets.find((asset) => asset.name === names.archive);
    const signature = assets.find((asset) => asset.name === names.signature);
    best = {
      tag: release.tag_name,
      version,
      archive,
      signature,
      prerelease: Boolean(release.prerelease),
    };
  }
  return best;
}

// The public keys the device trusts: base64 of the 32 raw bytes of each
// Ed25519 key, separated by commas or white space. More than one key lets a
// key be replaced without a gap.
function parsePublicKeys(text, crypto) {
  const keys = String(text || "")
    .split(/[\s,]+/)
    .filter((part) => part.length > 0)
    .map((part) => {
      const raw = Buffer.from(part, "base64");
      if (raw.length !== 32) {
        throw new Error("a public key is not 32 bytes of base64");
      }
      return crypto.createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
        format: "jwk",
      });
    });
  if (keys.length === 0) throw new Error("no public key is set");
  return keys;
}

// Whether the signature asset verifies the archive against one of the keys.
// The asset holds the 64 bytes of the Ed25519 signature over the archive's
// bytes, as base64 text or raw.
function verifySignature(archive, signatureAsset, keys, crypto) {
  let signature = signatureAsset;
  if (signature.length !== 64) {
    signature = Buffer.from(signatureAsset.toString("utf8").trim(), "base64");
  }
  if (signature.length !== 64) return false;
  return keys.some((key) => crypto.verify(null, archive, key, signature));
}

// The regular files of an uncompressed tar archive, by path. It reads the
// ustar format with the extensions a reproducible build writes: the prefix
// field, PAX headers and GNU long names. A path that leaves the archive is an
// error, as is a file named twice.
function readTar(buffer) {
  const files = new Map();
  let offset = 0;
  let longName = null;
  const text = (start, length) => {
    const field = buffer.subarray(start, start + length);
    const end = field.indexOf(0);
    return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
  };
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseInt(text(offset + 124, 12).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) throw new Error("tar: bad size");
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    const data = buffer.subarray(dataStart, dataStart + size);
    if (data.length !== size)
      throw new Error("tar: archive ends inside a file");
    let name = text(offset, 100);
    const prefix = buffer
      .subarray(offset + 257, offset + 263)
      .toString("latin1")
      .startsWith("ustar")
      ? text(offset + 345, 155)
      : "";
    if (prefix) name = `${prefix}/${name}`;
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8"));
      longName = path ? path[1] : longName;
      continue;
    }
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (longName !== null) {
      name = longName;
      longName = null;
    }
    if (type !== "0" && type !== "\0") continue;
    const path = name.replace(/^\.\//, "");
    if (path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`tar: path "${name}" leaves the archive`);
    }
    if (files.has(path))
      throw new Error(`tar: "${path}" is in the archive twice`);
    files.set(path, Buffer.from(data));
  }
  return files;
}

// The manifest of a package, checked against the release it came with.
function readManifest(files, { unit, version }) {
  const raw = files.get("manifest.json");
  if (!raw) throw new Error("the package has no manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    throw new Error(`manifest.json is not JSON: ${error.message}`);
  }
  if (
    manifest === null ||
    typeof manifest !== "object" ||
    Array.isArray(manifest)
  ) {
    throw new Error("manifest.json is not an object");
  }
  if (manifest.unit !== unit) {
    throw new Error(
      `the package is for unit "${manifest.unit}", not "${unit}"`,
    );
  }
  if (manifest.version !== version) {
    throw new Error(
      `the package carries version ${manifest.version}, its release ${version}`,
    );
  }
  const modules = manifest.modules === undefined ? {} : manifest.modules;
  if (
    modules === null ||
    typeof modules !== "object" ||
    Array.isArray(modules)
  ) {
    throw new Error("modules in the manifest is not an object");
  }
  return {
    unit: manifest.unit,
    version: manifest.version,
    commit: typeof manifest.commit === "string" ? manifest.commit : null,
    modules,
  };
}

// Whether a file of the package is a flow file, by the names the pipeline packs:
// `flows.json` and `flows_<hostname>.json`.
function isFlowFile(path) {
  const name = path.split("/").pop();
  return name === "flows.json" || /^flows_.+\.json$/.test(name);
}

// Whether an instance of the delivery subflow runs in these flows: one that is
// enabled, on an enabled tab or in a subflow that is itself used that way.
function runsDelivery(flows) {
  const byId = new Map(flows.map((node) => [node.id, node]));
  const seen = new Set();
  const used = (subflow) => {
    if (seen.has(subflow)) return false;
    seen.add(subflow);
    return flows.some((node) => {
      if (node.type !== `subflow:${subflow}` || node.d) return false;
      const holder = byId.get(node.z);
      if (!holder) return false;
      if (holder.type === "tab") return !holder.disabled;
      return holder.type === "subflow" && used(holder.id);
    });
  };
  return used(DELIVERY_SUBFLOW_ID);
}

// The flows of a package: its flow files, one after the other in the order of
// the archive. They must hold nodes with unique identifiers and use the
// delivery subflow, so that the device can still fetch the release after this
// one.
function readFlows(files) {
  const flows = [];
  const ids = new Set();
  const paths = [...files.keys()].filter(isFlowFile);
  if (paths.length === 0) throw new Error("the package holds no flow file");
  for (const path of paths) {
    if (path.endsWith("_cred.json")) {
      throw new Error(
        `${path} is a credentials file; a package never holds one`,
      );
    }
    const raw = files.get(path);
    let nodes;
    try {
      nodes = JSON.parse(raw.toString("utf8"));
    } catch (error) {
      throw new Error(`${path} is not JSON: ${error.message}`);
    }
    if (!Array.isArray(nodes))
      throw new Error(`${path} is not an array of nodes`);
    for (const node of nodes) {
      if (
        !node ||
        typeof node.id !== "string" ||
        typeof node.type !== "string"
      ) {
        throw new Error(`${path} holds a node without id or type`);
      }
      if (ids.has(node.id))
        throw new Error(`node ${node.id} is in the package twice`);
      if (node.credentials !== undefined) {
        throw new Error(
          `node ${node.id} carries credentials; a package never does`,
        );
      }
      ids.add(node.id);
      flows.push(node);
    }
  }
  if (!runsDelivery(flows)) {
    throw new Error(
      "the flows do not use the delivery subflow; the device could not fetch the next release",
    );
  }
  return flows;
}

// A value only the device holds stands in the released flows as
// `@device:NAME@`. The name is the key of the value in config.json.
const DEVICE_VALUE = /@device:([A-Z][A-Z0-9_]*)@/g;

// A value an export had taken out by hand, such as `VIN-REDACTED`. Deployed, it
// would overwrite the real value on the device.
const REDACTED = /\b[A-Z][A-Z0-9_]*-REDACTED\b/;

// Applies `change` to every string inside a value, keys left alone.
function mapStrings(value, change) {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value))
    return value.map((item) => mapStrings(item, change));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        mapStrings(item, change),
      ]),
    );
  }
  return value;
}

// Whether a node belongs to this subflow, whose code speaks of both forms and
// holds neither.
const isOwn = (node) => node.z === DELIVERY_SUBFLOW_ID;

// Throws when a flow holds a value that was taken out by hand.
function refuseRedacted(flows) {
  for (const node of flows) {
    if (isOwn(node)) continue;
    mapStrings(node, (text) => {
      const found = REDACTED.exec(text);
      if (found) {
        throw new Error(
          `node ${node.id} holds "${found[0]}", which would overwrite the value on the device; write it as @device:NAME@`,
        );
      }
      return text;
    });
  }
}

// The flows with the values of the device in place of their names, and the
// names the device holds no value for. A value may stand in the code of a
// function node, so it must not hold what ends a string there. An error names
// the value, never what it holds.
function fillDeviceValues(flows, values) {
  const missing = new Set();
  const fill = (text) =>
    text.replace(DEVICE_VALUE, (whole, name) => {
      const value = Object.prototype.hasOwnProperty.call(values, name)
        ? values[name]
        : undefined;
      if (value === undefined || value === "") {
        missing.add(name);
        return whole;
      }
      if (
        typeof value !== "string" ||
        /["'`\\\u0000-\u001f\u2028\u2029]|\$\{/.test(value)
      ) {
        throw new Error(
          `the device's value ${name} is not a text without quotes, backslashes and line breaks`,
        );
      }
      return value;
    });
  const filled = flows.map((node) =>
    isOwn(node) ? node : mapStrings(node, fill),
  );
  return { flows: filled, missing: [...missing].sort() };
}

// A value as text that does not depend on the order of its keys.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

// The property of this subflow that names the deploy it came with.
const DEPLOY_ID = "DEPLOY_ID";

const isDelivery = (node) => node.type === `subflow:${DELIVERY_SUBFLOW_ID}`;

const withoutDeployId = (env) =>
  (env || []).filter((entry) => entry.name !== DEPLOY_ID);

// The flows with the deploy named in each instance of this subflow. The change
// makes Node-RED restart the instance with every deploy, so an instance that
// reads this name has been started among the flows of that deploy.
function nameDeploy(flows, id) {
  return flows.map((node) =>
    isDelivery(node)
      ? {
          ...node,
          env: [
            ...withoutDeployId(node.env),
            { name: DEPLOY_ID, value: id, type: "str" },
          ],
        }
      : node,
  );
}

// Whether the flows are the ones of this deploy, also when somebody changed
// something else in them since.
function holdsDeploy(flows, id) {
  return flows.some(
    (node) =>
      isDelivery(node) &&
      (node.env || []).some(
        (entry) => entry.name === DEPLOY_ID && entry.value === id,
      ),
  );
}

// The nodes by identifier, each as text to compare. Credentials are left out,
// as the Admin API never returns them, and so are the name of the deploy and
// the list of modules the editor writes into `global-config`, which change
// nothing in what the flows do.
function comparable(flows) {
  const byId = new Map();
  for (const node of flows) {
    const { credentials, ...rest } = node;
    if (rest.type === "global-config") delete rest.modules;
    if (isDelivery(rest)) rest.env = withoutDeployId(rest.env);
    byId.set(node.id, canonical(rest));
  }
  return byId;
}

// The identifiers of the nodes that are not the same in both flows.
function differingNodes(one, other) {
  const a = comparable(one);
  const b = comparable(other);
  return [...new Set([...a.keys(), ...b.keys()])].filter(
    (id) => a.get(id) !== b.get(id),
  );
}

// The nodes somebody changed on the device since the last delivery that the
// new flows would undo. A change the new flows hold as well is not among them,
// so a change that went through the repository is delivered without a question.
// Without flows delivered before, every difference counts.
function undoneChanges(running, delivered, next) {
  const undone = new Set(differingNodes(running, next));
  if (!delivered) return [...undone];
  return differingNodes(running, delivered).filter((id) => undone.has(id));
}

// A few of the nodes by name or type, for a message.
function describeNodes(ids, ...sources) {
  const names = ids.slice(0, 5).map((id) => {
    const node = sources
      .flatMap((flows) => flows || [])
      .find((candidate) => candidate.id === id);
    const label = node && (node.label || node.name || node.type);
    return label ? `${label} (${id})` : id;
  });
  const more = ids.length - names.length;
  return `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

// The flows with the list of modules the running `global-config` has. Any
// change of that node makes Node-RED restart every flow, whatever the
// deployment type, and this list is the editor's note, not a setting.
function keepModuleList(flows, running) {
  return flows.map((node) => {
    if (node.type !== "global-config") return node;
    const own = running.find(
      (other) => other.id === node.id && other.type === node.type,
    );
    if (!own) return node;
    const { modules, ...rest } = node;
    return own.modules === undefined ? rest : { ...rest, modules: own.modules };
  });
}

// What Node-RED knows without a node module.
const OWN_TYPES = new Set(["tab", "subflow", "group", "global-config"]);

// The node types of the flows the device cannot run. With a type missing,
// Node-RED starts nothing of what a deploy changed. `nodes` is the answer of
// GET /nodes of the Admin API.
function missingTypes(flows, nodes) {
  const known = new Set();
  for (const set of Array.isArray(nodes) ? nodes : []) {
    // A set that failed to load brings no types, although it is listed.
    if (!set || set.enabled === false || set.err || !Array.isArray(set.types))
      continue;
    for (const type of set.types) known.add(type);
  }
  const subflows = new Set(
    flows
      .filter((node) => node.type === "subflow")
      .map((node) => `subflow:${node.id}`),
  );
  const missing = new Set();
  for (const { type } of flows) {
    if (!OWN_TYPES.has(type) && !subflows.has(type) && !known.has(type))
      missing.add(type);
  }
  return [...missing].sort();
}

// The modules the manifest needs that the device lacks, and the ones it has
// at another version. `nodes` is the answer of GET /nodes of the Admin API,
// which knows the modules that bring nodes; `versionOf` answers for one a
// function node imports, which brings none.
function checkModules(modules, nodes, versionOf = () => null) {
  const installed = new Map();
  for (const set of Array.isArray(nodes) ? nodes : []) {
    if (set && typeof set.module === "string")
      installed.set(set.module, set.version);
  }
  const missing = [];
  const differing = [];
  for (const [module, version] of Object.entries(modules)) {
    if (module === "node-red") continue;
    if (!installed.has(module)) {
      const found = versionOf(module);
      if (found) installed.set(module, found);
    }
    if (!installed.has(module)) missing.push(module);
    else if (version && installed.get(module) !== version) {
      differing.push(
        `${module} ${installed.get(module)} (package built with ${version})`,
      );
    }
  }
  return { missing, differing };
}

module.exports = {
  DELIVERY_SUBFLOW_ID,
  parseVersion,
  compareVersions,
  versionOfTag,
  assetNames,
  selectRelease,
  parsePublicKeys,
  verifySignature,
  readTar,
  readManifest,
  readFlows,
  refuseRedacted,
  fillDeviceValues,
  differingNodes,
  nameDeploy,
  holdsDeploy,
  undoneChanges,
  describeNodes,
  keepModuleList,
  missingTypes,
  checkModules,
};
