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

const release = (tag, extra = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: [
    { name: `${tag}.tar.gz`, url: `u/${tag}` },
    { name: `${tag}.tar.gz.sig`, url: `s/${tag}` },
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
  assert.equal(stable.archive.name, "cerbo-v1.0.0.tar.gz");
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
  schema: 1,
  unit: "cerbo",
  version: "1.0.0",
  flows: ["flows.json"],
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
    [manifestOf({ ...good, schema: 2 }), /schema 2/],
    [manifestOf({ ...good, unit: "other" }), /unit "other"/],
    [manifestOf({ ...good, version: "1.0.1" }), /version 1.0.1/],
    [manifestOf({ ...good, flows: [] }), /no flow file/],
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
  const manifest = { flows: ["flows.json"] };
  const filesOf = (nodes) =>
    new Map([["flows.json", Buffer.from(JSON.stringify(nodes))]]);
  assert.equal(core.readFlows(filesOf(flows()), manifest).length, 4);
  const disabled = flows().map((n) =>
    n.id === "inst1" ? { ...n, d: true } : n,
  );
  const cases = [
    [new Map(), /not in the package/],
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
  ];
  for (const [files, error] of cases) {
    assert.throws(() => core.readFlows(files, manifest), error);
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
