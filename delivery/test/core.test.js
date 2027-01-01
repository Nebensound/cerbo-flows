"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");

const core = require("../src/core.js");
const { tar, tarEntry, keyPair, flows } = require("./helpers.js");

test("versions read as the pipeline writes them", () => {
  assert.deepEqual(core.parseVersion("1.2.3").parts, [1, 2, 3]);
  assert.equal(core.parseVersion("1.2.3-pre.4").pre, 4);
  for (const bad of [
    "1.2",
    "01.2.3",
    "1.2.3-pre.0",
    "1.2.3-rc.1",
    "v1.2.3",
    null,
  ]) {
    assert.equal(core.parseVersion(bad), null, String(bad));
  }
  const order = [
    "0.9.9",
    "1.0.0-pre.1",
    "1.0.0-pre.2",
    "1.0.0",
    "1.0.1",
    "1.1.0",
    "2.0.0",
  ];
  for (let i = 1; i < order.length; i += 1) {
    const lower = core.parseVersion(order[i - 1]);
    const higher = core.parseVersion(order[i]);
    assert.ok(
      core.compareVersions(lower, higher) < 0,
      `${order[i - 1]} < ${order[i]}`,
    );
    assert.ok(core.compareVersions(higher, lower) > 0);
  }
  assert.equal(
    core.compareVersions(
      core.parseVersion("1.0.0"),
      core.parseVersion("1.0.0"),
    ),
    0,
  );
});

test("a tag is a release of the unit only with the unit's prefix", () => {
  assert.equal(core.versionOfTag("cerbo-v1.0.0", "cerbo").text, "1.0.0");
  assert.equal(core.versionOfTag("cerbo-planner-v1.0.0", "cerbo"), null);
  assert.equal(core.versionOfTag("v1.0.0", "cerbo"), null);
  assert.equal(core.versionOfTag(undefined, "cerbo"), null);
});

const release = (tag, extra = {}, file = tag.replace("-v", "-")) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: [
    { name: `${file}.tar.gz`, url: `u/${tag}` },
    { name: `${file}.tar.gz.sig`, url: `s/${tag}` },
  ],
  ...extra,
});

test("the channel decides which releases count", () => {
  const releases = [
    release("cerbo-v1.0.0"),
    release("cerbo-v1.1.0", { prerelease: true }),
    release("cerbo-v1.2.0", { draft: true }),
    release("other-v9.0.0"),
  ];
  const stable = core.selectRelease(releases, {
    unit: "cerbo",
    channel: "stable",
    current: null,
  });
  assert.equal(stable.tag, "cerbo-v1.0.0");
  assert.equal(stable.archive.name, "cerbo-1.0.0.tar.gz");
  const testing = core.selectRelease(releases, {
    unit: "cerbo",
    channel: "test",
    current: null,
  });
  assert.equal(testing.tag, "cerbo-v1.1.0");
  assert.equal(testing.prerelease, true);
  assert.throws(
    () => core.selectRelease(releases, { unit: "cerbo", channel: "beta" }),
    /unknown channel/,
  );
});

test("only a newer release that was not refused is taken", () => {
  const releases = [
    release("cerbo-v1.0.0"),
    release("cerbo-v1.1.0"),
    release("cerbo-v1.2.0"),
  ];
  const pick = (current, refused) =>
    core.selectRelease(releases, {
      unit: "cerbo",
      channel: "stable",
      current,
      refused,
    });
  assert.equal(pick("1.2.0"), null);
  assert.equal(pick("1.3.0"), null);
  assert.equal(pick("1.0.0").tag, "cerbo-v1.2.0");
  assert.equal(pick("1.0.0", { "1.2.0": "broken" }).tag, "cerbo-v1.1.0");
  const missing = core.selectRelease([{ tag_name: "cerbo-v2.0.0" }, null], {
    unit: "cerbo",
    channel: "stable",
  });
  assert.equal(missing.archive, undefined);
});

test("a signature verifies only the archive it was made for, with a trusted key", () => {
  const signer = keyPair();
  const stranger = keyPair();
  const archive = Buffer.from("the package");
  const raw = crypto.sign(null, archive, signer.privateKey);
  const keys = core.parsePublicKeys(
    `${stranger.publicKey}, ${signer.publicKey}`,
    crypto,
  );
  assert.equal(core.verifySignature(archive, raw, keys, crypto), true);
  assert.equal(
    core.verifySignature(
      archive,
      Buffer.from(raw.toString("base64")),
      keys,
      crypto,
    ),
    true,
  );
  assert.equal(
    core.verifySignature(Buffer.from("the packagf"), raw, keys, crypto),
    false,
  );
  const onlyStranger = core.parsePublicKeys(stranger.publicKey, crypto);
  assert.equal(core.verifySignature(archive, raw, onlyStranger, crypto), false);
  assert.equal(
    core.verifySignature(archive, Buffer.from("short"), keys, crypto),
    false,
  );
  assert.throws(() => core.parsePublicKeys("", crypto), /no public key/);
  assert.throws(() => core.parsePublicKeys("AAAA", crypto), /not 32 bytes/);
});

test("a tar archive is read with its long names", () => {
  const long = `${"a".repeat(120)}.json`;
  const archive = Buffer.concat([
    tarEntry("dir", Buffer.alloc(0), "5"),
    tarEntry("././@LongLink", Buffer.from(`${long}\0`), "L"),
    tarEntry("ignored", Buffer.from("x")),
    tarEntry("pax", Buffer.from("27 path=from/pax/header.json\n"), "x"),
    tarEntry("ignored2", Buffer.from("y")),
    tarEntry("file.json", Buffer.from("z"), "0", "prefixed"),
    tarEntry("./plain", Buffer.from("w")),
    Buffer.alloc(1024, 0),
  ]);
  const files = core.readTar(archive);
  assert.deepEqual(
    [...files.keys()],
    [long, "from/pax/header.json", "prefixed/file.json", "plain"],
  );
  assert.equal(files.get(long).toString(), "x");
});

test("a tar archive that escapes, repeats or ends early is refused", () => {
  assert.throws(
    () => core.readTar(tar({ "../evil": "x" })),
    /leaves the archive/,
  );
  assert.throws(() => core.readTar(tar({ "/abs": "x" })), /leaves the archive/);
  const twice = Buffer.concat([
    tarEntry("a", Buffer.from("1")),
    tarEntry("a", Buffer.from("2")),
  ]);
  assert.throws(() => core.readTar(twice), /twice/);
  const cut = tarEntry("a", Buffer.from("123456")).subarray(0, 514);
  assert.throws(() => core.readTar(cut), /ends inside a file/);
  const badSize = tarEntry("a", Buffer.from("1"));
  badSize.write("zzzzzzzzzzz\0", 124);
  assert.throws(() => core.readTar(badSize), /bad size/);
});

const manifestOf = (body) =>
  new Map([["manifest.json", Buffer.from(JSON.stringify(body))]]);
const good = {
  unit: "cerbo",
  version: "1.0.0",
};

test("the manifest must match the release", () => {
  const ok = core.readManifest(
    manifestOf({ ...good, commit: "abc", modules: { a: "1" } }),
    {
      unit: "cerbo",
      version: "1.0.0",
    },
  );
  assert.equal(ok.commit, "abc");
  assert.deepEqual(
    core.readManifest(manifestOf(good), { unit: "cerbo", version: "1.0.0" })
      .modules,
    {},
  );
  const cases = [
    [new Map(), /no manifest/],
    [new Map([["manifest.json", Buffer.from("{")]]), /not JSON/],
    [manifestOf([]), /not an object/],
    [manifestOf({ ...good, unit: "other" }), /unit "other"/],
    [manifestOf({ ...good, version: "1.0.1" }), /version 1.0.1/],
    [manifestOf({ ...good, modules: [] }), /modules/],
  ];
  for (const [files, error] of cases) {
    assert.throws(
      () => core.readManifest(files, { unit: "cerbo", version: "1.0.0" }),
      error,
    );
  }
});

test("the flows must be whole and keep the delivery subflow", () => {
  const filesOf = (nodes) =>
    new Map([["flows.json", Buffer.from(JSON.stringify(nodes))]]);
  assert.equal(core.readFlows(filesOf(flows())).length, 4);
  const disabled = flows().map((n) =>
    n.id === "inst1" ? { ...n, d: true } : n,
  );
  const offTab = flows().map((n) =>
    n.id === "tab1" ? { ...n, disabled: true } : n,
  );
  // In a subflow of its own, it runs only where that one is used.
  const nested = [
    ...flows().map((n) => (n.id === "inst1" ? { ...n, z: "outer" } : n)),
    { id: "outer", type: "subflow", name: "Outer", in: [], out: [] },
  ];
  const user = { id: "inst2", type: "subflow:outer", z: "tab1", wires: [] };
  const cases = [
    [new Map(), /no flow file/],
    [new Map([["flows_cred.json", Buffer.from("{}")]]), /credentials file/],
    [new Map([["flows.json", Buffer.from("[")]]), /not JSON/],
    [filesOf({}), /not an array/],
    [filesOf([{ id: "x" }]), /without id or type/],
    [filesOf([...flows(), { id: "n1", type: "debug" }]), /twice/],
    [
      filesOf([
        ...flows(),
        { id: "c", type: "mqtt-broker", credentials: { user: "u" } },
      ]),
      /credentials/,
    ],
    [filesOf(flows().filter((n) => n.id !== "inst1")), /delivery subflow/],
    [filesOf(disabled), /delivery subflow/],
    [filesOf(offTab), /delivery subflow/],
    [filesOf(nested), /delivery subflow/],
    [filesOf([...nested, { ...user, z: "outer" }]), /delivery subflow/],
    [filesOf([...nested, { ...user, z: "gone" }]), /delivery subflow/],
  ];
  assert.equal(core.readFlows(filesOf([...nested, user])).length, 6);
  for (const [files, error] of cases) {
    assert.throws(() => core.readFlows(files), error);
  }
});

test("modules are held against what the device has installed", () => {
  const result = core.checkModules(
    { "node-red": "4.1.0", a: "1.0.0", b: "2.0.0", c: "", d: "1.0.0" },
    [
      { module: "node-red" },
      { module: "a", version: "1.0.0" },
      { module: "b", version: "1.9.0" },
      { module: "c" },
      null,
    ],
  );
  assert.deepEqual(result.missing, ["d"]);
  assert.deepEqual(result.differing, ["b 1.9.0 (package built with 2.0.0)"]);
  assert.deepEqual(core.checkModules({ a: "1" }, null).missing, ["a"]);
});

test("a module a function node imports is looked up where it lies", () => {
  const versionOf = (name) => (name === "moment" ? "2.30.1" : null);
  const result = core.checkModules(
    { moment: "2.30.1", dayjs: null },
    [],
    versionOf,
  );
  assert.deepEqual(result, { missing: ["dayjs"], differing: [] });
});

test("the flow files are found by the names the pipeline packs", () => {
  const node = (id) => Buffer.from(JSON.stringify([{ id, type: "debug" }]));
  const files = new Map([
    ["manifest.json", Buffer.from("{}")],
    ["flows.json", Buffer.from(JSON.stringify(flows()))],
    ["more/flows_gx.json", node("x1")],
    ["other.json", node("x2")],
  ]);
  const ids = core.readFlows(files).map((n) => n.id);
  assert.ok(ids.includes("x1"));
  assert.ok(!ids.includes("x2"));
});

test("values of the device stand in the flows by name", () => {
  const nodes = [
    { id: "a", type: "tab", env: [{ name: "V", value: "@device:CAR_ID@" }] },
    { id: "b", type: "function", func: 'const v = "@device:CAR_ID@";' },
  ];
  const filled = core.fillDeviceValues(nodes, { CAR_ID: "X1" });
  assert.deepEqual(filled.missing, []);
  assert.equal(filled.flows[0].env[0].value, "X1");
  assert.equal(filled.flows[1].func, 'const v = "X1";');
  assert.deepEqual(core.fillDeviceValues(nodes, {}).missing, ["CAR_ID"]);
  for (const bad of ['a"b', "a\\b", "a\nb", "${x}", 5]) {
    assert.throws(
      () => core.fillDeviceValues(nodes, { CAR_ID: bad }),
      (error) =>
        /CAR_ID/.test(error.message) && !error.message.includes(String(bad)),
    );
  }
});

test("a value that was taken out by hand is refused", () => {
  assert.throws(
    () => core.refuseRedacted([{ id: "a", func: 'x = "VIN-REDACTED"' }]),
    /node a holds "VIN-REDACTED"/,
  );
  core.refuseRedacted([{ id: "a", name: "nothing redacted" }]);
});

test("only changes the new flows would undo are in the way", () => {
  const base = [
    { id: "a", type: "debug", name: "1" },
    { id: "b", type: "debug", name: "1" },
  ];
  const edited = [{ id: "a", name: "2", type: "debug" }, base[1]];
  const next = [edited[0], { id: "b", type: "debug", name: "3" }];
  assert.deepEqual(core.undoneChanges(base, base, next), []);
  assert.deepEqual(core.undoneChanges(edited, base, next), []);
  assert.deepEqual(core.undoneChanges(edited, base, base), ["a"]);
  // A node added on the device, and one removed there.
  const added = [...base, { id: "c", type: "debug" }];
  assert.deepEqual(core.undoneChanges(added, base, next), ["c"]);
  assert.deepEqual(core.undoneChanges([base[0]], base, next), ["b"]);
  // Nothing delivered yet: every difference counts.
  assert.deepEqual(core.undoneChanges(base, null, next), ["a", "b"]);
  assert.match(
    core.describeNodes(["a", "z", "1", "2", "3", "4"], base),
    /^1 \(a\), z, .* and 1 more$/,
  );
});

test("the module list of the editor is neither a change nor a restart", () => {
  const running = [
    { id: "g", type: "global-config", env: [], modules: { a: "1" } },
  ];
  const next = [
    { id: "g", type: "global-config", env: [], modules: { a: "2" } },
  ];
  assert.deepEqual(core.differingNodes(running, next), []);
  assert.deepEqual(core.keepModuleList(next, running), running);
  assert.deepEqual(core.keepModuleList(next, []), next);
});

test("node types the device lacks are named", () => {
  const nodes = [
    { types: ["debug"], enabled: true },
    { types: ["off"], enabled: false },
  ];
  nodes.push({ enabled: true, types: ["broken"], err: "Error: failed" });
  assert.deepEqual(core.missingTypes(flows(), nodes), []);
  assert.deepEqual(
    core.missingTypes(
      [
        ...flows(),
        ...["off", "new", "broken", "subflow:none"].map((type) => ({ type })),
      ],
      nodes,
    ),
    ["broken", "new", "off", "subflow:none"],
  );
});
