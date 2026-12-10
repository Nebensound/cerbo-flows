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

A release of a unit is what the build `node-red` of the pipeline
([Nebensound/pipeline#354](https://github.com/Nebensound/pipeline/issues/354))
and its signature
([Nebensound/pipeline#355](https://github.com/Nebensound/pipeline/issues/355))
are to produce. Until they exist, this is the form the subflow reads, and the
form those issues are to write:

- **Tag**: the unit's release, `<unit>-vX.Y.Z` (or `<unit>-vX.Y.Z-pre.N`), as
  the pipeline names a component's records.
- **Assets** of the GitHub release of that tag:
  - `<tag>.tar.gz`: the package, a gzip-compressed tar archive;
  - `<tag>.tar.gz.sig`: the Ed25519 signature over the exact bytes of
    `<tag>.tar.gz`, 64 bytes, as base64 text or raw.
- **Content** of the archive:
  - `manifest.json`, with the keys below;
  - the flow files the manifest names.

| Key       | Meaning                                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `schema`  | `1`, the version of this form.                                                                                                 |
| `unit`    | The unit the package belongs to. It must be the unit the device follows.                                                       |
| `version` | The version, `X.Y.Z` or `X.Y.Z-pre.N`. It must be the version of the tag.                                                      |
| `commit`  | The commit the package was built from.                                                                                         |
| `flows`   | The paths of the flow files in the archive. Together they are every flow the device runs.                                      |
| `modules` | The Node-RED modules the flows use, as an object of module name and version. A module the device lacks holds the release back. |

The flows of a package must be whole: unique identifiers, no credentials, and
an instance of this subflow that is not disabled, so that the device can still
fetch the release after it. A package that breaks one of these rules is
refused before anything is applied.

## Channels

A device follows one channel. `stable` takes full releases; `test` takes
pre-releases as well. A release marked as a pre-release on GitHub is on `test`
only, and taking the mark away puts it on `stable`. Drafts are never taken.

## What a run does

Every minute the subflow wakes; it checks when the interval has passed, or at
once when it receives a message whose payload is `check`.

1. When a deploy is waiting and this instance started after it, the deploy is
   confirmed: its version becomes the one that runs.
2. It lists the releases of the repository and takes the newest release of the
   unit on its channel that is newer than what runs and was not refused.
3. It fetches the package and its signature and verifies the signature against
   the public keys on the device. Then it reads the manifest and the flows.
4. It compares the modules of the manifest with `GET /nodes` of the Admin API.
5. In mode `check` it stops here and reports the release as available.
6. In mode `apply` it saves the running flows (`GET /flows`), starts the
   watchdog and deploys the new flows (`POST /flows`, deployment type `full`).

A release that does not verify, or whose content breaks the rules above, is
refused and not fetched again; a newer release is still taken. A failed
download, a release without its assets yet, or a missing module is tried again
at the next interval.

Every run sends a message with the outcome in `msg.payload`: `result`
(`up-to-date`, `available`, `applied`, `waiting`, `confirmed`, `blocked`,
`refused` or `error`), `version`, `message` and `at`. The status of the
subflow shows the same.

## Confirmation and return

A deploy replaces the flows that ran, this subflow among them. Whether the new
flows start is therefore decided outside them: before it deploys, the subflow
starts a watchdog as a process of its own, which outlives the deploy.

- The new flows confirm the deploy as soon as their instance of this subflow
  runs and its settings read.
- If no confirmation comes within the confirmation time, the watchdog refuses
  the version and deploys the saved flows again. The device then runs the
  flows before and passes the refused version over.
- If Node-RED refuses the new flows, nothing changed, and the version is
  refused at once.

The state lives in the state folder, `/data/home/nodered/.node-red/delivery`
by default, which an update of the firmware leaves alone:

| File                  | Content                                                                         |
| --------------------- | ------------------------------------------------------------------------------- |
| `state.json`          | The version that runs, a waiting deploy, the refused versions, the last result. |
| `previous-flows.json` | The flows that ran before the last deploy.                                      |
| `watchdog.js`         | The watchdog, written before every deploy.                                      |
| `config.json`         | What the device alone holds; written when the device is enrolled.               |

## Properties

| Property           | Default                                 | Meaning                                                                                |
| ------------------ | --------------------------------------- | -------------------------------------------------------------------------------------- |
| `REPOSITORY`       | none                                    | The repository of the installation, `owner/name`.                                      |
| `UNIT`             | none                                    | The unit whose releases the device takes.                                              |
| `CHANNEL`          | `stable`                                | `stable` or `test`.                                                                    |
| `MODE`             | `check`                                 | `check` verifies and reports only; `apply` deploys.                                    |
| `INTERVAL_MINUTES` | `60`                                    | How often it looks for a release.                                                      |
| `CONFIRM_SECONDS`  | `300`                                   | How long new flows have to confirm before the watchdog returns.                        |
| `PUBLIC_KEYS`      | from `config.json`                      | The trusted Ed25519 keys, base64 of the 32 raw bytes, separated by commas.             |
| `GITHUB_TOKEN`     | from `config.json`                      | The token that reads the repository.                                                   |
| `ADMIN_URL`        | `https://localhost:1881`                | The Admin API of Node-RED on the device.                                               |
| `ADMIN_TOKEN`      | from `config.json`                      | A bearer token for the Admin API, when it asks for one.                                |
| `ADMIN_VERIFY_TLS` | `false`                                 | Whether the certificate of the Admin API is verified; the device's own is self-signed. |
| `STATE_DIR`        | `/data/home/nodered/.node-red/delivery` | The state folder.                                                                      |
| `API_URL`          | `https://api.github.com`                | The GitHub API.                                                                        |
| `NODE_BINARY`      | `node`                                  | The program that runs the watchdog.                                                    |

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
  "publicKeys": ["<base64 of the 32 raw bytes of the release key>"]
}
```

## Access to the repository

A release asset is not a Git object, so a deploy key, which works for Git over
SSH only, cannot fetch it. The subflow reads releases through the GitHub API
with a token instead: a fine-grained token limited to the one repository of
the installation, with read access to its contents, gives a device nothing but
its own releases. Whether that is the way, or the package reaches the device
over Git with a deploy key, is decided in
[#9](https://github.com/Nebensound/cerbo-flows/issues/9).

## Limits

- A deploy replaces every flow of the device. A package holds all of them, the
  flows an installation writes itself included.
- Node-RED keeps the credentials of a node under its identifier. A node that
  keeps its identifier from one release to the next keeps its credentials; a
  node a release removes loses them, also when the watchdog later puts it
  back. The generator ([#8](https://github.com/Nebensound/cerbo-flows/issues/8))
  must therefore give nodes fixed identifiers.
- The confirmation shows that this subflow runs in the new flows, not that
  every other flow works.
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

A test fails when `delivery.json` is not what the build writes. The pipeline
has no check for JavaScript yet, so `src/` and `test/` are excluded in
`.nebensound/repo.toml` and the tests are run by hand until it has one.
