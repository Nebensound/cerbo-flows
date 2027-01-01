# Delivery

The subflow that brings a GX device to the released flows of its unit. It runs
on the device beside the flows it manages: at an interval it looks for a newer
release in the repository of the installation, fetches the package, verifies
its signature and applies the flows through the Admin API of Node-RED. It
runs nothing it cannot verify, and it returns to the flows before when the new
ones do not start.

The device fetches; nothing is pushed to it. So a device needs no address that
is reachable from outside, and it can read nothing but the repository of its
own installation.

- [`delivery.json`](delivery.json): the subflow, ready to import. It is written
  by [`src/build.js`](src/build.js); do not edit it by hand.
- [`src/`](src/): the code of the subflow, tested on its own.
- [`test/`](test/): the tests.

This implements [#10](https://github.com/Nebensound/cerbo-flows/issues/10).

## The package

A release of a unit is what the build `node-red` of the pipeline writes
([Nebensound/pipeline#354](https://github.com/Nebensound/pipeline/issues/354),
from v0.6.0). The signature beside it is still to come
([Nebensound/pipeline#355](https://github.com/Nebensound/pipeline/issues/355));
until then no release can be applied.

- **Tag**: the unit's release, `<unit>-vX.Y.Z` (or `<unit>-vX.Y.Z-pre.N`).
- **Assets** of the GitHub release of that tag:
  - `<unit>-X.Y.Z.tar.gz`: the package, a gzip-compressed tar archive;
  - `<unit>-X.Y.Z.tar.gz.sig`: the Ed25519 signature over the exact bytes of
    the package, 64 bytes, as base64 text or raw.
- **Content** of the archive:
  - `manifest.json`, with the keys below;
  - the flow files: every `flows.json` and `flows_<hostname>.json`. Together
    they are every flow the device runs.

| Key       | Meaning                                                                                                                                         |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `unit`    | The unit the package belongs to. It must be the unit the device follows.                                                                        |
| `version` | The version, `X.Y.Z` or `X.Y.Z-pre.N`. It must be the version of the tag.                                                                       |
| `commit`  | The commit the package was built from.                                                                                                          |
| `modules` | The modules the flows use, as an object of module name and version, or `null` for no version. A module the device lacks holds the release back. |

The flows of a package must be whole: unique identifiers, no credentials, no
value that was taken out by hand (see
[Values the device holds](#values-the-device-holds)), and an instance of this
subflow that is not disabled, so that the device can still fetch the release
after it. A package that breaks one of these rules is refused before anything
is applied.

## Channels

A device follows one channel. `stable` takes full releases; `test` takes
pre-releases as well. A release marked as a pre-release on GitHub is on `test`
only, and taking the mark away puts it on `stable`. Drafts are never taken.

The pipeline publishes every release as a full one today, so both channels take
the same releases until it can mark one as a pre-release.

## What a run does

Every minute the subflow wakes; it checks when the interval has passed, or at
once when it receives a message whose payload is `check` or `replace`. Such a
message does nothing while a deploy waits; the result says to send it again.

1. When a deploy is waiting, it only looks what became of it (see
   [Confirmation and return](#confirmation-and-return)).
2. It lists the releases of the repository and takes the newest release of the
   unit on its channel that is newer than what runs and was not refused.
   Without one, it compares the running flows with the delivered ones.
3. In mode `apply` it waits while the installation is busy.
4. It fetches the package and its signature and verifies the signature against
   the public keys on the device. Then it reads the manifest and the flows.
5. It makes sure that the device has every module and node type the flows use,
   and puts the values of the device into the flows. A module a function node
   imports must stand in the `package.json` of the user folder, as Node-RED
   would install it with npm otherwise.
6. It compares the flows with the running ones. The same flows need no deploy.
   Flows that would undo a change made on the device are held back.
7. In mode `check` it stops here and reports the release as available.
8. In mode `apply` it saves the running flows, starts the watchdog and deploys
   the new flows.

A release that does not verify, or whose content breaks the rules above, is
refused and not fetched again; a newer release is still taken. Everything else
is tried again: at the next interval, or with the next minute while the
installation is busy.

Every run sends a message with the outcome in `msg.payload`: `result`,
`version`, `message` and `at`. The status of the subflow shows the same.

| `result`            | Meaning                                                                |
| ------------------- | ---------------------------------------------------------------------- |
| `up-to-date`        | Nothing newer, and the device runs what was delivered.                 |
| `available`         | A release is verified and could be applied; the mode is `check`.       |
| `applied`           | The release is deployed and waits for its confirmation.                |
| `waiting`           | A deploy waits for its confirmation, or the installation is busy.      |
| `confirmed`         | The release is the version that runs.                                  |
| `changed-on-device` | Somebody changed the flows on the device; nothing was overwritten.     |
| `blocked`           | The device lacks a module, a node type or a value.                     |
| `refused`           | The release is not applied, now or later.                              |
| `error`             | The run failed, for instance because GitHub does not accept the token. |
| `rolled-back`       | The new flows did not confirm; the flows before run again.             |
| `rollback-failed`   | The flows before could not be put back; see below.                     |

### Only changed nodes restart

Flows are deployed with the deployment type `nodes`: Node-RED restarts the
nodes that differ and leaves the others running, also when the watchdog returns
to the flows before. Some things still restart more:

- This subflow restarts with every deploy, as the deploy writes its name into
  the hidden property `DEPLOY_ID`. That is how the subflow knows that the new
  flows started; the comparisons leave the property out.
- A change of the node `global-config` restarts every flow, whatever the
  deployment type. The list of modules the editor writes into it is therefore
  left as the device has it; only a change of its environment variables counts.
- A change of a subflow restarts every instance of it.

### While the installation is busy

`HOLD_URL` names an address on the device that answers JSON, and `HOLD_FIELD`
the field of it that is `true` while nothing may be deployed, for instance
while a planner computes. Without a clear `false`, an address that gives no
answer included, the deploy waits and the result is `waiting`.

### Changes made on the device

Flows changed in the editor are reported as `changed-on-device`, with the names
of the nodes, and never undone without being asked:

- A release that holds the same change is applied as usual. So a change tried on
  the device and then brought into the repository needs nothing else.
- A release that would undo the change is held back. The payload `replace` lets
  this one release through.
- The first release on a device has nothing to compare with. When it is not
  what the device runs, it waits for `replace` as well.

When somebody deploys in the editor between the comparison and the deploy,
Node-RED refuses the deploy, and the subflow looks again. What somebody has
changed in an open editor and not deployed yet cannot be seen from outside;
the editor itself tells them that the flows on the device have changed.

## Confirmation and return

Whether the new flows start is decided outside them: before it deploys, the
subflow starts a watchdog as a process of its own, which outlives the deploy.

- The subflow that came with the new flows confirms the deploy once it has run
  for a minute, counted anew after a restart of Node-RED. Flows that bring
  Node-RED down again and again, or that Node-RED takes and does not start,
  therefore never confirm.
- If no confirmation comes within the confirmation time, the watchdog refuses
  the version and deploys the saved flows again. It keeps trying for ten
  minutes, since a Node-RED that keeps falling answers only for moments. No
  other release is deployed until it is done. When it does not succeed, the
  result is `rollback-failed`, and the flows to return to stay in
  `previous-flows.json` until the next deploy.
- A deploy that is not on the device, because it never reached Node-RED or
  because somebody put other flows in its place, is reported as an error and
  tried again.
- If Node-RED refuses the new flows, nothing changed, and the version is
  refused at once.

The state lives in the state folder, `/data/home/nodered/.node-red/delivery`
by default, which an update of the firmware leaves alone. The flows in it hold
the values of the device, so only the user of Node-RED can read them.

| File                   | Content                                                                         |
| ---------------------- | ------------------------------------------------------------------------------- |
| `state.json`           | The version that runs, a waiting deploy, the refused versions, the last result. |
| `delivered-flows.json` | The flows of the version that runs, to see changes made on the device.          |
| `previous-flows.json`  | The flows that ran before the last deploy.                                      |
| `replaced-flows.json`  | The flows the watchdog replaced when it last returned.                          |
| `watchdog.js`          | The watchdog, written before every deploy.                                      |
| `config.json`          | What the device alone holds; written when the device is enrolled.               |

## Properties

| Property           | Default                        | Meaning                                                                                |
| ------------------ | ------------------------------ | -------------------------------------------------------------------------------------- |
| `REPOSITORY`       | none                           | The repository of the installation, `owner/name`.                                      |
| `UNIT`             | none                           | The unit whose releases the device takes.                                              |
| `CHANNEL`          | `stable`                       | `stable` or `test`.                                                                    |
| `MODE`             | `check`                        | `check` verifies and reports only; `apply` deploys.                                    |
| `INTERVAL_MINUTES` | `60`                           | How often it looks for a release.                                                      |
| `CONFIRM_SECONDS`  | `300`                          | How long new flows have to confirm before the watchdog returns; 240 or more.           |
| `HOLD_URL`         | none                           | An address that says whether the installation is busy.                                 |
| `HOLD_FIELD`       | `running`                      | The field of its answer that is `true` while nothing may be deployed.                  |
| `PUBLIC_KEYS`      | from `config.json`             | The trusted Ed25519 keys, base64 of the 32 raw bytes, separated by commas.             |
| `GITHUB_TOKEN`     | from `config.json`             | The token that reads the repository.                                                   |
| `ADMIN_URL`        | `https://localhost:1881`       | The Admin API of Node-RED on the device.                                               |
| `ADMIN_TOKEN`      | from `config.json`             | A bearer token for the Admin API, when it asks for one.                                |
| `ADMIN_VERIFY_TLS` | `false`                        | Whether the certificate of the Admin API is verified; the device's own is self-signed. |
| `USER_DIR`         | `/data/home/nodered/.node-red` | The user folder of Node-RED, where the installed modules lie.                          |
| `STATE_DIR`        | `delivery` in `USER_DIR`       | The state folder.                                                                      |
| `API_URL`          | `https://api.github.com`       | The GitHub API.                                                                        |
| `NODE_BINARY`      | `node`                         | The program that runs the watchdog.                                                    |

The mode starts at `check`, so that a device can show what it would take
before it takes anything.

### `config.json`

Token and keys are best kept in `config.json` in the state folder, not in the
properties. The file belongs to the device: no package carries it and no
deploy changes it, whatever identifiers the new flows give their nodes. A
property that is set wins over the file.

```json
{
  "githubToken": "<token that reads the repository of the installation>",
  "publicKeys": ["<base64 of the 32 raw bytes of the release key>"],
  "values": { "VEHICLE_ID": "<a value only the device holds>" }
}
```

Only the user of Node-RED should be able to read the file (`chmod 600`).

### Values the device holds

A value that must not enter a repository, and that no credential of a node can
hold, stands in the released flows by name as `@device:VEHICLE_ID@`. The device
puts in the value of that name from `values` in `config.json`, in the
properties of nodes and in the code of function nodes alike. A value is a text
without quotes, backslashes and line breaks. A name the device holds no value
for holds the release back.

A package that still holds a value somebody took out by hand, such as
`VIN-REDACTED`, is refused: deployed, it would overwrite the real value.

## Access to the repository

A release asset is not a Git object, so a deploy key, which works for Git over
SSH only, cannot fetch it. The subflow reads releases through the GitHub API
with a fine-grained token instead: limited to the one repository of the
installation, with read access to its contents, it gives a device nothing but
its own releases.

The token is made without an expiry date, which the organization's policy for
tokens has to allow. It then stays valid until somebody revokes it, so the
token of a device that is lost or taken out of service is revoked at once. When
GitHub does not accept a token, the result is `error` and the message says so;
the flows keep running.

## Limits

- A deploy replaces every flow of the device. A package holds all of them, the
  flows an installation writes itself included.
- A firmware update or a loss of power while a deploy waits ends the watchdog.
  The new flows then confirm themselves when they run; when they do not, a
  person has to put `previous-flows.json` back.
- Node-RED keeps the credentials of a node under its identifier. A node that
  keeps its identifier from one release to the next keeps its credentials; a
  node a release removes loses them, also when the watchdog later puts it
  back. The generator ([#8](https://github.com/Nebensound/cerbo-flows/issues/8))
  must therefore give nodes fixed identifiers.
- The confirmation shows that Node-RED stays up and runs this subflow among the
  new flows, not that every other flow works.
- Reporting the state to a place outside the device is
  [#11](https://github.com/Nebensound/cerbo-flows/issues/11); enrolling a
  device is [#12](https://github.com/Nebensound/cerbo-flows/issues/12).

## Development

The function node carries the modules of `src/` as text. After a change to
`src/`, write the subflow again and format it:

```sh
node delivery/src/build.js
npx prettier --write delivery/delivery.json
node --test delivery/test/*.test.js
```

The tests in `node-red.test.js` run the subflow in a real Node-RED and are
skipped unless `NODE_RED` names one; the file says how.

A test fails when `delivery.json` is not what the build writes. The pipeline
has no check for JavaScript yet, so `src/` and `test/` are excluded in
`.nebensound/repo.toml` and the tests are run by hand until it has one.
