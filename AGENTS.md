# Working on the subflows

This file is for whoever adds or changes a subflow here, or the generator that
later puts flows together from them. The
[coding guidelines](https://github.com/Nebensound/coding-guidelines) hold for
this repository; this file adds only what is particular to it.

- Nothing specific to a customer or an installation enters this repository: no
  name, no address, no site identifier. A subflow is reusable, so anything that
  differs between installations is a property of the subflow that the
  installation sets.
- No credential, token or password in any flow, and no credentials file of
  Node-RED (`flows_cred.json` and the like). A subflow takes such values as
  properties or environment variables that the installation provides.
- No internal host name. Hosts and addresses are properties as well.
- Everything is English: identifiers, node names, comments, documentation,
  commit messages, issues and pull requests.
