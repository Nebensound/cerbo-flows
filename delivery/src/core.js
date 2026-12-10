// The decisions of the delivery flow, without input or output: which release
// to take, whether a package verifies, what it holds and whether it may be
// applied. Everything here is a pure function, so that it can be tested
// outside Node-RED; the modules it needs are passed in.

"use strict";

// The type every delivered flow file must use, so that a package can never
// take away the flow that brings the next one. It is the subflow of this
// folder, under the fixed identifier the build gives it.
const DELIVERY_SUBFLOW_ID = "c3b0f10de11e0001";

// The manifest schema this flow reads.
const MANIFEST_SCHEMA = 1;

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

// The names of the two assets a release of the unit carries.
function assetNames(tag) {
  return { archive: `${tag}.tar.gz`, signature: `${tag}.tar.gz.sig` };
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
    const names = assetNames(release.tag_name);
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
  if (manifest.schema !== MANIFEST_SCHEMA) {
    throw new Error(
      `manifest schema ${manifest.schema} is not ${MANIFEST_SCHEMA}`,
    );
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
  if (!Array.isArray(manifest.flows) || manifest.flows.length === 0) {
    throw new Error("the manifest names no flow file");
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
    flows: manifest.flows,
    modules,
  };
}

// The flows of a package: the flow files the manifest names, one after the
// other. They must hold nodes with unique identifiers and use the delivery
// subflow, so that the device can still fetch the release after this one.
function readFlows(files, manifest) {
  const flows = [];
  const ids = new Set();
  for (const path of manifest.flows) {
    const raw = files.get(path);
    if (!raw) throw new Error(`the flow file ${path} is not in the package`);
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
  const delivered = flows.some(
    (node) => node.type === `subflow:${DELIVERY_SUBFLOW_ID}` && !node.d,
  );
  if (!delivered) {
    throw new Error(
      "the flows do not use the delivery subflow; the device could not fetch the next release",
    );
  }
  return flows;
}

// The modules the manifest needs that the device lacks, and the ones it has
// at another version. `nodes` is the answer of GET /nodes of the Admin API.
function checkModules(modules, nodes) {
  const installed = new Map();
  for (const set of Array.isArray(nodes) ? nodes : []) {
    if (set && typeof set.module === "string")
      installed.set(set.module, set.version);
  }
  const missing = [];
  const differing = [];
  for (const [module, version] of Object.entries(modules)) {
    if (module === "node-red") continue;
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
  MANIFEST_SCHEMA,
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
  checkModules,
};
