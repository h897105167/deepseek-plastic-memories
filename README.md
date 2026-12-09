<img src="docs/banner.png" alt="deepseek-plastic-memories" width="100%">

# deepseek-plastic-memories

[![Version](https://img.shields.io/badge/version-0.1.0-6ea8ff?style=flat-square)](https://github.com/h897105167/deepseek-plastic-memories/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-3ddc84?style=flat-square)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-Web%20UI-a78bfa?style=flat-square)](https://github.com/deepseek-ai)
[![GitHub stars](https://img.shields.io/github/stars/h897105167/deepseek-plastic-memories?style=flat-square&color=8fb4ff)](https://github.com/h897105167/deepseek-plastic-memories/stargazers)

给 DeepSeek Harness 装一块可以捏的记忆。

便签决定模型在这一轮**先看到什么、最后看到什么**；发送之前，你就能看见系统提示词、工具、历史、AGENTS.md、技能、项目记忆和当前输入是怎么拼成一份请求的。

> 如果你也在用 DSH 跑长任务，或者经常调 system prompt、AGENTS.md 和项目上下文，这个插件适合你。

它把「模型到底收到了什么」从一个黑盒变成一张可以展开、对照、复制的装配图。所有便签、开关和报文都在本地，不上传内容，不做使用统计。

## 功能

- **便签式记忆**：一份全局便签库，按预设决定启用哪些；便签只修饰用户输入，分前缀与后缀，不再按轮次偷偷塞进上下文。
- **看得见的发送前预演**：按当前状态重新装配一遍系统提示词，逐段展示系统提示词、工具声明、用户输入、AGENTS.md、技能目录、其它插件注入、项目记忆和运行时上下文。
- **完整的请求报文**：按真实发送顺序拼出 system、tools、历史消息、当前草稿与预计追加，可一键复制，字节数和字符数分开统计。
- **项目记忆，按工作区开启**：`.plame/` 下保存项目便签与配置；后台 AI 通过 `project_note` 维护，也可以手动增删改。
- **代码引用可校验**：项目便签可带 `path:line` 引用，服务端读取真实文件，记录版本、整行原文和上下文；文件变了会做唯一重定位，不猜。
- **系统页**：系统提示词按段、AGENTS.md 按标题节、工具声明按工具名拆开；每张便签标出来源，支持逐节悬停高亮。
- **空输入也能预演**：输入框为空时，发送页与报文直接按当前预设的启用便签拼出这一轮用户输入，不再退回上一次实发。
- **只做运行期替换**：不改内核、插件、技能或 profile 文件；卸载或停用即恢复。

<img src="docs/how-it-works.png" alt="一轮请求是怎么装出来的" width="100%">

## 安装

要求：带 Web UI 的 DeepSeek Harness。面板是 Web 客户端插件；纯 TUI / headless 不显示面板。

**1. 克隆仓库**

```bash
git clone https://github.com/h897105167/deepseek-plastic-memories.git
```

**2. 在 profile 的补丁文件里注册插件**

编辑 `~/.dsh/profiles/web/cordis.patch.yml`（Windows 是 `%USERPROFILE%\.dsh\profiles\web\cordis.patch.yml`），加入：

```yaml
- insert:
    - id: deepseek-plastic-memories
      name: "C:/path/to/deepseek-plastic-memories/index.mjs"
      config: {}
```

把 `name` 换成仓库里 `index.mjs` 的**绝对路径**。macOS / Linux 写成 `/Users/you/plugins/deepseek-plastic-memories/index.mjs` 这样的形式。

**3. 重启 DSH**

侧边栏出现「记忆」面板即安装成功。插件会自己在 `$DSH_HOME/plastic-memories/` 下创建数据目录。

**更新**

```bash
cd deepseek-plastic-memories
git pull
```

然后重启 DSH。便签、项目记忆和设置都保存在数据目录里，更新不会覆盖。

## 使用

面板左侧是「便签 / 系统 / 项目 / 设置」四个页签，右侧常驻「发送 / 报文 / 历史」三页。

| 位置 | 页面 | 能做什么 |
| --- | --- | --- |
| 左栏 | 便签 | 新建、编辑、合并成组、拖动换位、按预设开关 |
| 右栏 | 发送 | 看这一轮会装成什么：系统提示词逐段、工具、输入、指令、技能、记忆、运行时 |
| 右栏 | 报文 | 按实发顺序看完整纯文本请求，一键复制 |
| 右栏 | 历史 | 按轮次回看真实请求里压了什么 |
| 左栏 | 系统 | 管理系统提示词段、AGENTS.md 标签、工具声明 |
| 左栏 | 项目 | 项目便签、代码引用、项目 AGENTS.md |
| 左栏 | 设置 | 高亮缓动、上游探测 |

### 便签与预设

便签有标题、正文和位置。**位置只有两种：前缀、后缀。**

- 前缀会在用户输入之前出现，适合放长期偏好、项目约定、回答口径。
- 后缀会在用户输入之后出现，适合放输出格式、检查清单、这一轮特别提醒。
- 同一组里前缀永远排在后缀上面。
- 点「合并」把多张便签收进一个组合；拖动把手只做同层换位，不改变分组关系。
- 便签库是全局的，不归属某个预设。预设只记录「这一轮启用哪些便签」；切换预设就是换一套开关，正文仍然共享。

输入框为空时，发送页和报文会直接用启用便签拼出「前缀 + 后缀」的用户输入，并明确标成「仅便签 · 输入框为空」。DSH 在空草稿下本来就不允许发送，所以这只是一种预演，不会替你发出空消息。

### 发送前预演

「发送」页不读缓存里的旧结果，而是用宿主自己的 `systemPrompt.assemble({ scope: agent })` 按当前状态重新装一遍，再拆成卡片：

- 系统提示词：每一段一张卡，显示段名、order、字节数、是否 `complete`，点段名展开全文。
- 工具声明：按工具名逐条列出。
- 用户输入：实时读宿主编辑器的 `SessionInput` 草稿；输入框里打什么，这里就显示什么。
- 工作区指令：AGENTS.md / CLAUDE.md 按标题节展开。
- 技能目录、其它插件注入、项目记忆、运行时上下文：各自成块，能铺开全文。
- 请求概要：实测与估算分列，不混成一句。

系统提示词卡有「预演 / 上次实发」两个视角。预演回答「现在按发送会装成什么」，实发是上一轮真正从 waterfall 采到的原文。预演失败时会如实回退到实发并给出原因，不会拿预演冒充已经发出去的内容。

### 完整报文

「报文」页把 system、tools、messages 按请求里的真实顺序拼成一份纯文本：

1. 系统提示词
2. 工具声明
3. 宿主 `session.deriveMessages()` 派生出的此前消息
4. 本轮草稿
5. 内容有变化的预计追加

此前消息就是上一次请求真正发出的完整 `messages`，包含历史对话、AGENTS.md、技能目录、时间上下文和记忆载荷；草稿只出现一次。字节与字符只统计各段正文，不含装饰分隔线。

它只做只读拼装，不改会话、不落库。上游额外注入不在本地，无法出现在这份文本里，由「上游内容」卡单独说明。

### 项目记忆

项目记忆默认关闭，按工作区生效。开启后会在项目根创建 `.plame/`：

```text
.plame/
├── config.json
└── notes.json
```

项目便签是长期约束、决定和背景，不随单轮对话消失。后台 AI 通过 `project_note` 工具维护：先读项目，再根据用户提示写 `title` / `body` 和 `path:line` 引用。项目页也保留手动入口：新建、改名、编辑、删除、开关。

引用由服务端打开工作区里的真实文件校验，记录文件版本、整行原文和前后两行上下文；文件之后变化时按上下文做唯一重定位，没有锚点就要求重新选择。读取只接受工作区相对路径，拒绝绝对路径、`..`、盘符、NUL、`.plame` 与敏感文件，单次最多 20 条。

写入走 containment 检查、文件锁和版本校验。并发修改会得到冲突，而不是互相覆盖；损坏的 JSON 会改名留档，不会被静默归一成空。

### 系统页

系统提示词、AGENTS.md 和工具声明统一由「系统」页接管。

- 系统提示词按装配段拆成便签（`sys:<段名>`），只允许启用 / 禁用；关闭的段从 `system-prompt/assemble` 的结果里移除。
- AGENTS.md 按文件里的标题节拆开，可改名、换位、改正文或关闭；标签按 `tagOrder` 拼接，文件本身一个字节都不动。
- 工具声明按工具名拆开，只通过 `tools.restrict({ deny })` 关闭。
- 每张便签带来历徽标：内核、插件或自定义。内核便签只能关闭，不能删除。
- `complete` 段由宿主在瀑布之后强制恢复，面板标成「完整段 · 只读」，不假装能改。

这些改动都是**运行期临时替代**，不会写回内核、插件或 profile 文件。停用插件后，一切回到宿主原来的样子。

### 悬停与定位

指针停在便签、组合或技能上时，右栏对应段落会滚进视野并点亮：

- 普通便签点亮「用户输入」卡里对应的前缀 / 后缀片段。
- 项目便签点亮「项目记忆」载荷里对应的那一段。
- 系统提示词、AGENTS.md、工具声明按节高亮，不再整卡换色。

高亮缓动默认开启，可在设置里关掉。系统开启 `prefers-reduced-motion: reduce` 时，所有动画与过渡自动关闭。

## 数据与安全

- 数据目录：`$DSH_HOME/plastic-memories/`（未设置 `DSH_HOME` 时是 `~/.dsh/plastic-memories/`），包含 `memories.json`、`sources.json`、`ledger.json`、`labels.json`、`probe.json` 等。
- 项目数据：工作区内的 `.plame/config.json` 与 `.plame/notes.json`。
- 不上传便签，不做使用统计，不包含遥测。
- 项目文件写入带路径 containment 检查，拒绝符号链接与越界路径。
- 代码引用只读，绑定真实路径和文件句柄，防符号链接替换。
- 上游探测会创建一个隔离子会话，向你配置的模型发一条可编辑的探测消息；这是唯一会出网的路径，结果只存在本地 `probe.json`。

## 已知限制

- 面板需要 DSH 的 Web UI；纯 TUI / headless 不显示面板。
- 「发送」页的预演是重新装配，不等于上游最终一定收到同样的内容；上游额外注入只能由「上游内容」卡单独提示。
- 报文里的字节数只统计正文，不含分隔线；token 估算是近似区间，不是分词器实测。
- 空草稿只做预演，不会实际发送；DSH 在空草稿下禁用发送按钮。
- 上游探测的判定依赖供应商回报的 usage；没有 usage 或基线没置空时只报「无法判断」。
- 项目便签的自动维护依赖模型调用 `project_note`；模型不调用时，只能手动维护。
- 拖动换位按鼠标事件实现，未在触屏上验证。
- 技能门控无法隐藏同一作用域内 rank 更近的同名技能，这是宿主的分层语义。
- 自动生成便签已下线；旧接口与测试仍在，正常面板不会触发。
- 界面文案目前只有中文。

## 开发

```bash
npm run check   # JS 语法 + 静态不变量
npm test        # 448 项断言
```

目录：

| 路径 | 作用 |
| --- | --- |
| `index.mjs` | 插件入口：注入、路由、技能门控、系统拆解与透视接线 |
| `client.js` | 浏览器侧「记忆」面板 |
| `lib/` | 存储、装配、报文、项目记忆、来源扫描、上游探测 |
| `test/` | 单元与路由回归测试 |
| `skills/label/SKILL.md` | 标签生成的默认提示词与输出契约 |

欢迎提 issue 和 PR。改动请附带测试，保持 `npm run check` 与 `npm test` 全绿。

## License

[Apache-2.0](LICENSE) © 2026 h897105167

如果这个插件帮你少猜了几次「模型到底看到了什么」，点个 star 就是最好的支持。
