# cerbo-flows

Reusable [Node-RED](https://nodered.org) subflows for Victron GX devices, such
as the Cerbo GX. They are meant to be shared by the installations of one
organization, so that a fix or an improvement is made once and reaches every
installation that uses the subflow.

Later, this repository will also hold a generator that puts the flows of an
installation together from these subflows.

The repository is being set up. What it holds so far:

- [`delivery/`](delivery/): the subflow with which a device fetches, verifies
  and applies the released flows of its installation.

## Contributing

Changes follow the [coding guidelines](https://github.com/Nebensound/coding-guidelines).
What is particular to this repository is written in [`AGENTS.md`](AGENTS.md).

## License

Licensed under the [EUPL-1.2](LICENSE).
