# Third-party notices

Dependencies are pinned in `package-lock.json` and `src-tauri/Cargo.lock`. Their upstream licenses apply to those components.

| Component | Source and notices |
| --- | --- |
| `unpdf` PDF parser | The installed package includes its MIT license and nested notices in `dist/licenses/`. [unpdf source](https://github.com/unjs/unpdf) |
| PDF character maps and standard fonts | Installed from [pdfjs-dist 6.5.438](https://www.npmjs.com/package/pdfjs-dist/v/6.5.438). See the [Adobe notice](daemon/knowledge/pdf-data/LICENSE_ADOBE), [Foxit notice](daemon/knowledge/pdf-data/LICENSE_FOXIT), and [Liberation Sans license](daemon/knowledge/pdf-data/LICENSE_LIBERATION). |
| T3 Code protocol reference | T3 Code v0.1.13, copyright (c) 2026 T3 Tools Inc. The upstream source is [MIT licensed](https://raw.githubusercontent.com/pingdotgg/t3code/v0.1.13/LICENSE). Mattie distributes its own adapter for the protocol. |
| WeChat iLink protocol reference | The public [Weixin protocol](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md) is maintained by Tencent as part of [openclaw-weixin](https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/LICENSE), copyright (c) 2026 Tencent. |
| DeepSeek Harness protocol reference | Mattie's plugin targets the [open-source DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Host contracts. |
| Weather data | Live data by [Open-Meteo](https://open-meteo.com/en/license) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Mattie derives lighting categories from the weather codes. |

Product and provider names identify the corresponding integrations.
