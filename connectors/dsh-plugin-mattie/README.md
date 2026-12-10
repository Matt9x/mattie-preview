# Mattie for DeepSeek Harness

This Cordis host plugin sends turn and tool activity to the local Mattie bridge. With approval routing enabled, a desk decision answers the specific approval already requested by the harness. A missing desk or a timeout delegates to the next native answerer.

## Run from a Mattie checkout

Start `npm run bridge` and select **Local Bridge** in Mattie. Generate a profile overlay from the repository root.

```sh
node connectors/mattie-connect.mjs --print dsh > mattie.dsh.json
```

Pass `--patch ./mattie.dsh.json` to a compatible installed Host profile. Consult the [upstream CLI guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md) for profiles and use the simulator for local verification.

The generated overlay contains the absolute module URL. Set `approvals` to `true` in that overlay to answer native permission prompts on the desk. Cordis composes answerers in order. Place Mattie before another answerer that would otherwise claim every request. The host's approval policy still decides whether to ask.

## Events and configuration

The default bindings target the Host contracts in `@deepseek-ai/dsh` 0.2.2-rc.1. Override any name under `config.events`. The session channel receives `(session, { type, data })`. The five lifecycle names below select record types on that channel.

| Key | Default | Use |
| --- | --- | --- |
| `session` | `session/event` | Live session records |
| `turnStart`, `thinking` | `turn/start`, `step/start` | Start or resume thinking |
| `toolCall`, `toolResult` | `tool/call`, `tool/result` | Show the tool and its result transition |
| `turnEnd` | `turn/end` | Mark the turn complete |
| `approval` | `approval/request` | Answer once, reject, or call the native `next()` |
| `error` | `agent/request-error` | Report a failure and continue the native retry waterfall |

`config.bridgeUrl` and `config.timeoutMs` override `MATTIE_BRIDGE_URL` and `MATTIE_APPROVAL_TIMEOUT_MS`. Telemetry is asynchronous. Cancellation withdraws an outstanding question. Prompts, tool result bodies and conversation history stay in the harness. [Upstream event contracts](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/framework/events.md)

## Simulate and package

```sh
node connectors/dsh-plugin-mattie/simulator.mjs --gate
npm pack ./connectors/dsh-plugin-mattie
```

The simulator supplies a local EventEmitter context and a sample file edit. With `--gate`, select its slot and press **Approve** or **Abort**. The npm archive contains the plugin, simulator, HTTP client and normalizer, with no runtime dependencies. After installing the archive, use `dsh-plugin-mattie` as the Cordis plugin name.
