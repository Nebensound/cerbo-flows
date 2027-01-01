// The body of the function node "check and apply". The build puts the modules
// of this folder in front of it, so `device` and `WATCHDOG_SOURCE` are defined;
// `modHttp` and the other `mod…` names are the node's modules.

const COLORS = {
  confirmed: "green",
  "up-to-date": "green",
  available: "blue",
  applied: "blue",
  waiting: "blue",
  blocked: "yellow",
  refused: "red",
  error: "red",
  "rollback-failed": "red",
  "changed-on-device": "yellow",
};

// A run is over after ten minutes at the latest. The mark carries its time, so
// that one left behind by a restart does not stop the flow for good where the
// device keeps its context in files.
const busySince = context.get("busySince");
if (busySince && Date.now() - busySince < 10 * 60 * 1000) return null;
context.set("busySince", Date.now());
try {
  // Settings that do not read stop the run before anything else, a
  // confirmation included: a deploy that left the device unable to fetch is
  // not confirmed and is undone by the watchdog.
  const settings = device.readSettings(
    (name) => env.get(name),
    () => Date.now(),
    (stateDir) => device.readConfig(modFs, modPath, stateDir),
  );
  const run = device.createDevice(
    {
      http: modHttp,
      https: modHttps,
      fs: modFs,
      path: modPath,
      zlib: modZlib,
      crypto: modCrypto,
      child_process: modChildProcess,
      url: modUrl,
    },
    settings,
    { watchdogSource: WATCHDOG_SOURCE },
  );
  const outcome = await run.check({
    force: msg.payload === "check",
    replace: msg.payload === "replace",
    startedAt: context.get("startedAt"),
  });
  if (outcome) {
    const version = outcome.version ? ` ${outcome.version}` : "";
    node.status({
      fill: COLORS[outcome.result] || "grey",
      shape: "dot",
      text: `${outcome.result}${version}`,
    });
    if (
      ["refused", "error", "rollback-failed", "changed-on-device"].includes(
        outcome.result,
      )
    )
      node.warn(outcome.message);
    node.send({ topic: "delivery", payload: outcome });
  }
} catch (error) {
  node.status({ fill: "red", shape: "ring", text: error.message.slice(0, 60) });
  node.error(error, msg);
} finally {
  context.set("busySince", 0);
}
return null;
