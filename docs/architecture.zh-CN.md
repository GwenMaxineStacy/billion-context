# 架构总览

> 系统架构的唯一枢纽。本页放**整体架构图**与**模块总表**；每个模块在本目录下有独立页面（中英各一份），每页配自己的图。
> English: [architecture.md](./architecture.md)
> 日本語: [architecture.ja.md](./architecture.ja.md)
>
> **实时维护文档（owner 裁定 2026-11-08）**：任何改动模块边界 / 数据流 / 表 / 车道 / 线上路径的 PR，必须**同一 PR** 更新对应页面 + 图 + 本总表。机械部分由 CI 强制（`tools/check-architecture-docs.mjs`）；规则条文见 [AGENTS.md](../AGENTS.md)「Documentation Layout」。

## 请求路径与存储

![整体架构](./architecture/assets/architecture-current.zh-CN.svg)
（位图备选：[architecture-current.zh-CN.png](./architecture/assets/architecture-current.zh-CN.png)）

宿主提供消息和会话标识，协议适配器准备本轮请求，内核分配引用、投影折叠结果，再由代理发给模型。插件确认、Responses 检查点和存储提交各自证明不同的事实。

## 模块总表

| 模块 | 一句话 | 页面 | 状态 |
|---|---|---|---|
| `storage` | SQLite 写入权、迁移与投影 | [storage.zh-CN.md](./architecture/storage.zh-CN.md) · [EN](./architecture/storage.md) | ✅ |
| `pipeline` | 请求管道（handle / prepare-* / relay / inject） | [pipeline.zh-CN.md](./architecture/pipeline.zh-CN.md) · [EN](./architecture/pipeline.md) | ✅ |
| `lanes` | 宿主车道（dsh / pi / opencode / codex / 裸代理 + lane-decisions；Pi Anthropic 全量请求兼容） | [lanes.zh-CN.md](./architecture/lanes.zh-CN.md) · [EN](./architecture/lanes.md) | ✅ |
| `kernel` | 压缩内核（acp-kernel：折叠 / 摘要 / ref 账本） | [kernel.zh-CN.md](./architecture/kernel.zh-CN.md) · [EN](./architecture/kernel.md) | ✅ |
| `identity` | 会话与消息身份（session id / persona fork / msgid 通道） | [identity.zh-CN.md](./architecture/identity.zh-CN.md) · [EN](./architecture/identity.md) | ✅ |
| `fastpaths` | 续传校验与全量重放 | [fastpaths.zh-CN.md](./architecture/fastpaths.zh-CN.md) · [EN](./architecture/fastpaths.md) | ✅ |
| `webui` | Web 面板与 admin 面 | [webui.zh-CN.md](./architecture/webui.zh-CN.md) · [EN](./architecture/webui.md) | ✅ |
| `update` | 自更新、advisory、插件安装 | [update.zh-CN.md](./architecture/update.zh-CN.md) · [EN](./architecture/update.md) | ✅ |

上表是唯一账本——CI 校验 `✅` 行必有 en+zh-CN 页面成对、且不存在表外的孤儿页面。

## 与其他文档的关系

- **文件级地图**（哪个文件干什么，一行一个）：[reference/architecture.md](../reference/architecture.md)——CI 强制它覆盖全部 `src/` 文件。
- **施工流程**（构建 / 测试 / 发版 / git 机制）：[reference/](../reference/README.md)。
- **身份教义**（身份规则背后的 why）：[message-identity](./message-identity.zh-CN.md) · [session-identity](./session-identity.zh-CN.md) · [identity-channels](./identity-channels.zh-CN.md)。
- **面向读者的总览**（README 里那张）：[how-it-works](../how-it-works.zh-CN.svg)。

## 维护规则

- **同 PR 规则**（owner 裁定 2026-11-08）：结构变化 ⇒ 文档 + 图 + 总表行，同一 PR。不存在「文档回头补」。
- **CI 车道 `architecture-docs`**（`tools/check-architecture-docs.mjs`）强制机械部分：
  1. `reference/architecture.md` 列全全部 tracked `src/` 文件（无缺失、无幽灵条目）；
  2. 总表每个 `✅` 行都有 en + `.zh-CN` 两个页面文件，且不存在表外孤儿页面；
  3. 每个页面引用自己的 `assets/<模块>.{en,zh-CN}.svg` **和** `.png` 备选，文件必须存在；
  4. 每个 SVG 基础良构（标签配对、无未转义 `&`——曾有一次英文图因此渲染出破图）。
- 图的**视觉新鲜度**机器查不了：靠同 PR 规则 + review 兜底。图一律矢量优先（SVG），PNG 作备选随附（AGENTS.md 文档规则）。
