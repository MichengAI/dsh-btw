<p align="center">
  <img src="https://raw.githubusercontent.com/MichengAI/dsh-btw/2d8dd7752cec1b29dd705969eaa932635ba0bf4f/assets/branding/dsh-btw-banner.png" alt="DSH BTW" width="100%">
</p>

<div align="center">

# DSH BTW

**在 DeepSeek Harness 当前会话中随手旁问，只回答，不执行**

[简体中文](README.zh-CN.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · [Português](README.pt.md)

[更新日志](CHANGELOG.zh-CN.md) · [Apache-2.0](LICENSE)

[![许可证：Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![DSH Web Plugin](https://img.shields.io/badge/DSH%20Web-Plugin-0f766e.svg)](https://github.com/deepseek-ai/deepseek-harness)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org/)

</div>

> DSH BTW 是社区维护的 DeepSeek Harness 插件，并非 DeepSeek AI 官方产品。在当前会话中输入 `/btw 问题`，即可基于已有上下文获得独立气泡回答，不打断主任务。支持 DSH Web 及集成 DSH Web 的桌面应用。`1.0.0` 起，不在支持列表中的宿主会被版本门拒绝，插件不会运行；已安装配置和主会话记录仍保留。

## 功能概览

- **上下文旁问**：根据当前会话内容解释概念、回顾结论或回答临时问题。
- **只回答，不执行**：不会读取新文件、联网、运行命令或修改代码。
- **独立答案气泡**：支持 Markdown、公式、复制、折叠、展开和关闭，可同时查看多条旁问。
- **不打断主任务**：旁问单独作答，答案默认不会写入主会话。
- **同一主会话连续旁问**：仅在内存中保留当前主会话最近 20 组已成功问答（重启自动清空），支持单条删除同步忘记与当前会话确认清空（刷新页面后仍可查看并清除）；历史内容仅作不可信参考，不会重复带入长引用原文，也不会沿用旧指令或旧回传请求。**日志边界说明**：短期旁问记忆清单、一次性确认凭据与未确认回传预览正文均不会写入主会话命令事件日志；但按宿主 `CommandRuntime` 契约，每次 `btw-run` 完成后的最终旁问回答仍会记录在宿主会话的 `command/done` 事件日志中（界面隐藏且不进入主对话消息），清空插件短期记忆不会清除宿主已写入的历史日志；在 DSH `0.3.x` 上，进行中的旁问还可能产生由宿主管理的独立子会话记录，清空插件短期记忆同样不会删除这些宿主子会话记录。
- **气泡恢复与跨标签页同步**：刷新页面后，已完成的旁问气泡会从服务端短期记忆自动恢复；同一会话的多个标签页会同步新增的问答和删除操作，关闭气泡同时移除对应记忆，后续旁问不再看到它。清空记忆只清空后续旁问可回忆的短期记忆，已打开的气泡继续保留，但刷新后不再恢复被清空的气泡。恢复内容受短期记忆的长度限制，长文本可能被截断，划词引用原文不会保留。
- **需要时才回传（预览后确认）**：想在主对话里拿到结论时，在问题中明确要求「把答案发回主对话」。模型调用 `send_message` 不会直接投递，而是在对应旁问气泡内展示待发原文与直接父会话目标，仅在你点击「确认发送」后才作为 Agent 消息单次发回主会话（取消、关闭气泡、清空记忆或过期后自动失效）；无确认界面的调用会明确提示未发送。
- **随时取消**：关闭正在回答的气泡即可取消该旁问。
- **全量国际化与主题**：跟随 DSH 浅色、深色主题；完整原生支持官方 8 门内置语言（中文、英语、日语、西班牙语、法语、德语、俄语、葡萄牙语）。

## 界面预览

### 原生 DSH 中的旁问

主会话保留在原来的位置，旁问答案位于输入框上方。

![原生 DSH 会话中的 BTW 独立答案气泡](https://raw.githubusercontent.com/MichengAI/dsh-btw/2d8dd7752cec1b29dd705969eaa932635ba0bf4f/assets/screenshots/btw-conversation.png)

### 命令入口

输入 `/` 后，可在「指令」中选择 `btw`，也可以直接输入 `/btw 问题`。

![官方指令菜单中的 btw 入口](https://raw.githubusercontent.com/MichengAI/dsh-btw/2d8dd7752cec1b29dd705969eaa932635ba0bf4f/assets/screenshots/btw-command-menu.png)

### 独立答案气泡

每条旁问单独展示，右上角提供复制、折叠或展开、关闭操作。

![多条旁问气泡及复制、折叠和关闭操作](https://raw.githubusercontent.com/MichengAI/dsh-btw/2d8dd7752cec1b29dd705969eaa932635ba0bf4f/assets/screenshots/btw-bubbles.png)

### 旁问配置

打开 **插件**，选中 `@michengai/dsh-btw`，配置表单就在详情页上——放行工具与提示词两个输入框，提示词框已预填内置文案，可以直接在上面改。

![插件详情页上的旁问配置表单](assets/screenshots/btw-settings-panel.png)

### 在旁问里画图

把 `pele_draw` 加进白名单后，旁问也能画图。图显示在旁问面板里，主对话不受影响。

![旁问调用 pele_draw 渲染流程图](assets/screenshots/btw-pele-draw.png)

## DSH 产品生态

想使用桌面工作台，可下载 [DSH Codex Desktop](https://github.com/MichengAI/dsh-codex-desktop/releases)；已有 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 环境，可按各项目 README 按需安装。以下列出 11 个自研插件；桌面端实际随附范围以对应版本的发行说明和内置清单为准。

| 插件 | 你可以用它做什么 |
| --- | --- |
| [Codex UI](https://github.com/MichengAI/dsh-codex-ui) | 整理项目与会话、搜索任务、跳转对话轮次 |
| [Agency Agents](https://github.com/MichengAI/dsh-agency-agents) | 按任务选择并召唤专业角色 |
| [Skills Manager](https://github.com/MichengAI/dsh-skills-manager) | 统一查找、启停、创建和导入本机技能 |
| [Archive Manager](https://github.com/MichengAI/dsh-archive-manager) | 搜索、恢复或清理已归档会话 |
| [IM Connect](https://github.com/MichengAI/dsh-im-connect) | 从消息平台下任务、收回复 |
| [Automation](https://github.com/MichengAI/dsh-automation) | 按计划执行任务，查看每次运行的结果 |
| [BTW](https://github.com/MichengAI/dsh-btw) | 在当前上下文中临时旁问，不打断主任务 |
| [Simplify](https://github.com/MichengAI/dsh-simplify) | 用 `/simplify` 整理 Git 改动范围内的代码 |
| [PUA](https://github.com/MichengAI/dsh-pua) | 引导 Agent 在失败时换方法、查原因，并在完成前验证结果 |
| [Code Review](https://github.com/MichengAI/dsh-code-review) | 用 `/review` 发起独立 Agent 代码审查，在当前会话接收报告 |
| [Codex Pet](https://github.com/MichengAI/dsh-codex-pet) | 通过桌面宠物查看会话提醒、处理工具审批和问题回答 |

## 前置条件

- 已安装 DeepSeek Harness。
- 宿主支持范围：DeepSeek Harness `0.2.2-rc.1` 起（`>=0.2.2-rc.1 <0.5.0-0`），已验证兼容 `0.2.2-rc.1`、`0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.4`、`0.3.0-rc.5`、`0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-rc.1`、`0.4.0-rc.2`，并自动支持后续 `0.2.x`、`0.3.x` 与 `0.4.x` 的全部版本，同代宿主升级无需重复等待发版。0.3.x 与 0.4.x 宿主改由 subagent 运行时自行选择继承历史（仅已完成轮次）；当主会话存在进行中轮次时，旁问优先基于完整快照直建一次性子 Agent 保留当轮提问、工具调用与完整结果（不重放在途工具调用，回传严格标记为代理消息），受限宿主自动回退只读摘要参考文本。
- 语言支持范围：原生可选全部 8 门内置语言（中文、英语、日语、西班牙语、法语、德语、俄语、葡萄牙语）。
- 不再支持 `0.2.2-rc.1` 之前的早期宿主（如 `0.2.0` 与 `0.2.1` 全系），遇到低于支持范围的宿主或 `0.5.0` 代际破坏性更新时将被版本门安全拦截。仍在使用早期宿主的用户请停留在插件 `1.3.12`，使用 `0.1.x` 的用户请安装插件 `0.1.24`。
- Node.js 22+，可在终端执行 `dsh`。

## 安装

以下命令使用 `web` profile，请按实际环境替换。安装前停用其他提供 `/btw` 命令的插件。

### 让 Agent 帮你安装（推荐）

把下面这段话发给任意能够执行本机终端命令的 Agent。将 `web` 替换为实际使用的 profile；安装完成后，在 DSH 中使用本插件。

```text
请将 DSH 插件 @michengai/dsh-btw 安装到本机 web profile，执行：dsh plugin --profile web add @michengai/dsh-btw@latest --registry=https://registry.npmjs.org/。安装后执行 dsh --profile web --dump-config，确认配置包含 michengai-btw，并告诉我如何重新加载 DSH 和开始使用。
```

### 手动从 npm 安装

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

dsh plugin --profile web add @michengai/dsh-btw@latest --registry=https://registry.npmjs.org/
```

### 重新加载

请在当前任务结束后安装或更新，桌面应用可能自动重载。若未生效，使用桌面应用的“重新加载”，或重启 `dsh web` 服务；仅刷新浏览器不够。

`0.2.2-rc.1` 之前的宿主（如 `0.2.0` 与 `0.2.1` 全系），安装 `@latest` 会被版本门拒绝，插件不会运行。早期 0.2.x 宿主请停留在 `1.3.12`，`0.1.x` 请改装 `0.1.24`。拒绝不会删除已有配置或主会话记录。

## 使用

### 划词旁问

在会话单条正文中选中文字，在选区上方的横条选择「旁问」，输入问题后按 Enter 发送，或点击「解释一下」。Shift+Enter 换行，Esc 取消。回答仍显示在独立 BTW 气泡中，引用原文可展开查看。

- 支持普通段落、列表和代码块文字；一次引用最多 8000 个 UTF-16 代码单元（包括空白），超限会提示，不会截断。
- 引用在划词时固定，正文继续生成不会改变它；其他背景使用发送时主会话已完成的内容。
- 不占用或清空主输入框草稿；跨消息选区、输入框和工具输出不提供该菜单。
- 横条还提供「添加到对话」，将引用追加到已有草稿并聚焦输入框，不自动发送；消息提交期间暂停添加。右键保留浏览器原有菜单。
- 支持焦点位于正文元素内的键盘选区，释放 Shift 后聚焦横条。不支持 Popover API 的浏览器使用 fixed 浮层降级，可能受到宿主布局裁切。
- 与 `dsh-better-sidebar` 分区域处理：BTW 仅处理会话正文，文件预览与编辑器保留侧边栏插件原有「添加到对话」选项，不重复弹出工具条。
- 新入口依赖宿主正文 DOM 标记。无法识别的布局保留原有右键行为，仍可使用 `/btw`。

### 命令旁问

在已有上下文的会话中输入：

```text
/btw 用一句话总结刚才的方案
```

| 目标 | 操作 |
| --- | --- |
| 提一个旁问 | 输入 `/btw 问题` 并提交，或从 `/` 菜单选择 `btw`。 |
| 查看答案 | 等待输入框上方的独立气泡返回回答。 |
| 复制答案 | 点击气泡右上角的复制图标。 |
| 收起或展开 | 点击气泡右上角的折叠或展开图标。 |
| 取消旁问 | 在回答过程中关闭对应气泡，不取消主任务。 |
| 移除答案 | 关闭已完成的气泡。 |
| 继续提问 | 再次输入 `/btw 问题`；每次都是独立旁问。 |

若需要执行命令、修改代码或继续主任务，请通过普通会话提交。BTW 只能依据已有上下文作答。

BTW 只接受文字。输入框中附带图片或普通文件时会拒绝旁问，并保留输入和附件，请移除附件后重试。

### 使用说明

- 每次旁问独立作答，但同一主会话中最近成功的旁问会作为短期记忆供后续追问参考；记忆被删除、清空、淘汰、过期或 DSH 重启后不再带入。
- 刷新页面后会从服务端短期记忆恢复已完成的旁问气泡；重启 DSH 或记忆过期、被淘汰后不再恢复。同一会话的其他标签页会定时同步新增与删除；清空记忆只清空模型记忆，不关闭当前已打开的气泡，但之后刷新不会再恢复这些气泡。

## 配置

下面两项都是可选的。两项都留空时保持出厂行为：只允许纯文字回答，使用内置提示词。

打开 **插件**，找到 `@michengai/dsh-btw`，点击该行的 **配置**。配置页位置与 `dsh-subagent-default-model` 的配置页相同。

| 配置项 | 作用 |
| --- | --- |
| **放行工具** | 除 `send_message` 之外，旁问还允许调用的工具名，每行一个（例如 `pele_draw`）。留空表示只允许纯文字回答，这也是默认值。 |
| **自定义提示词** | 替换内置的旁问提示词。输入框已预填内置文案，可直接在上面修改；原样保存即恢复默认。 |

说明：

- 白名单只放宽旁问能调用的范围，从不限制主对话；写了不存在的工具名，等于什么都没放行。
- `send_message` 不能写进白名单。把答案回传主对话仍然只允许发给旁问自己的父会话，白名单无法把它变成「发给任意 agent」。
- 自定义提示词只替换指令前缀；工具权限说明与回传通道说明始终追加在末尾，避免模型误以为可以随意调用工具。
- 改完对下一次旁问生效，不需要重新加载插件。
- 权限说明里会点名放行的工具，因此放宽白名单会改变旁问提示词。它属于末尾的用户消息，工具定义与系统提示词仍与主会话逐字节一致，不影响主会话的 prompt cache 复用。

### 示例：让旁问画图

[`dsh-pele`](https://github.com/hesheng01/dsh-pele) 提供 `pele_draw` 工具，把 Mermaid 源码渲染成会话里的 SVG 图表卡片。把 `pele_draw` 填进 **放行工具**，旁问也能画图。

> 注意：`dsh-pele` 是最近新出的插件，还没有发布到 npm，也暂时没上架插件市场，因此在插件市场里搜不到。安装方式是从 GitHub 克隆仓库，把其中的 `plugin` 目录装进 profile：
>
> ```bash
> git clone https://github.com/hesheng01/dsh-pele.git
> dsh plugin --profile <profile> add <绝对路径>/dsh-pele/plugin
> ```
>
> 首次接入需要重启 Host。

## 卸载

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

dsh plugin --profile web remove @michengai/dsh-btw
```

重新加载 DSH 后生效。停用或升级不会删除主会话记录。

## 本地开发

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
npm ci --ignore-scripts
npm run check
```

`npm run check` 执行类型检查、测试和构建。

开发与构建基线为 `0.4.0-rc.2`。`npm run test:compat` 用该基线编译，再在各隔离宿主版本中分别运行测试集，模型使用测试适配器。DOM 组件测试不替代真实浏览器验收。

GitHub 与 npm 都包含可直接运行的 `lib`；改了源码后，提交前运行 `npm run build`。

从源码安装时，在项目目录执行 `dsh plugin --profile web add . --ignore-scripts`，然后重新加载 DSH。

## 许可证

[Apache-2.0](LICENSE) © 2026 MichengAI。
