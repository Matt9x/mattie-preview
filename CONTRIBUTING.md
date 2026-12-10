# Contributing to Mattie

Use Node.js 24 and install from the lockfile with `npm ci --strict-peer-deps`. Start with Showcase Mode to reproduce UI issues. Keep the test data directory separate when running the Local Bridge against fixtures.

## Where to work

- `src/core/` owns desk state and event adapters. See the [event protocol](docs/EVENT_PROTOCOL.md).
- `src/scene/` owns the 3D desk, lighting, and props. The [asset contract](docs/blender-asset-contract.md) and [Blender guide](blender/README.md) document the prop pipeline.
- `bridge/`, `daemon/`, and `connectors/` own the local transport, workbench jobs, and provider hooks.
- `src-tauri/` owns the desktop shell. Install [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) and run `cargo check --locked --manifest-path src-tauri/Cargo.toml` for native changes.

Run `npm test`, `npm run typecheck`, and `npm run build` before requesting review. Run `npm run assets:validate` if you change the models or manifest. Include the behavior you exercised and distinguish mock and real provider results.

For public issues, include the commit, operating system, and steps using synthetic input. Remove keys, pairing codes, paths, and workspace content from shared logs. Use the [private reporting process](SECURITY.md) for suspected vulnerabilities.
