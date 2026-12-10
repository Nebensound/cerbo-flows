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
};

if (context.get("busy")) return null;
context.set("busy", true);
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
    startedAt: context.get("startedAt"),
  });
  if (outcome) {
    const version = outcome.version ? ` ${outcome.version}` : "";
    node.status({
      fill: COLORS[outcome.result] || "grey",
      shape: "dot",
      text: `${outcome.result}${version}`,
    });
    if (outcome.result === "refused" || outcome.result === "error")
      node.warn(outcome.message);
    node.send({ topic: "delivery", payload: outcome });
  }
} catch (error) {
  node.status({ fill: "red", shape: "ring", text: error.message.slice(0, 60) });
  node.error(error, msg);
} finally {
  context.set("busy", false);
}
return null;
