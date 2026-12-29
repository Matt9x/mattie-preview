# Mattie

Mattie is an interactive desk for following coding agents. Its 3D terminal, pixel cat, and tactile controls show what the agents are doing and when they need a decision.

## Try the Showcase

Install Node.js 24, then run these commands from the repository root.

```sh
npm ci --strict-peer-deps
npm run dev -- --host 127.0.0.1
```

Open the address printed by Vite. The browser starts in **Showcase Mode** with simulated agents and requires no account, pairing token, or Local Bridge. Choose **Run Demo** or press **Space**. Select a slot to inspect its activity and changes. When a slot requests approval, use the orange key or the inspector's **Approve** button. Press **?** for controls and **Space** to stop.

## Coordinate a team

Open [Fleet](docs/USER_GUIDE.md#fleet) with **Ctrl+I** or **Cmd+I**, or append `?view=fleet` to the web address. In the sandbox plan, choose **Auto** and select **Wait for @codex** under Claude Code. Run the simulation to see how tests wait for implementation even when the files differ. Use **Run queue** to jump to a pending request, then review the changes by file.

## Work with local agents

The [user guide](docs/USER_GUIDE.md) covers the Local Bridge, desktop app, workflow Studio, and provider connectors. Start with mock providers before connecting a real CLI or account. The Bridge listens on loopback and is intended for a trusted local machine. Keep it off public or shared network interfaces.

Local Bridge stores workbench data under `~/.mattie/` by default. Set `MATTIE_DATA_DIR` to use a separate location for test data. Review the [security reporting guidance](SECURITY.md) before sharing logs or an issue.

T3 Code, provider CLIs, and other services are optional and use separate installations or accounts. See [Integration notes](docs/INTEGRATIONS.md) for versions, service terms, and data that may leave your machine.

## Build and contribute

```sh
npm test
npm run typecheck
npm run build
npm run assets:validate
```

`npm run preview` serves the production web build. See [Contributing](CONTRIBUTING.md) for the repository layout and native build requirements, and [Third-party notices](THIRD_PARTY_NOTICES.md) for components with separate terms.

## License

Project code and documentation are [MIT licensed](LICENSE). The Mattie mark, app icons, GLB models, and Blender reference scene follow the [asset license](ASSET_LICENSE.md).
