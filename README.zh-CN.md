# 动态上下文（Dynamic Context）

[![CI](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml/badge.svg)](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-2563eb)](#快速安装)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) | 简体中文

别再因为闲置缓存失效一次白烧十几万未缓存 Token，也别拖着 300K+ 的长对话越聊越贵。**动态上下文**是一个零第三方依赖的 Antigravity App 插件：热缓存达上限时在回合结束自动原地执行原生 `/compact`，冷缓存空闲时零额外模型开销按原生 `@会话` 方式接力新会话，并在工具栏面板实时呈现真实缓存命中率与净省流数据。

![动态上下文预览](./assets/preview-zh.svg)

## 实测数据

基于日常开发账本中 **17 次真实触发**（6 次原地 `/compact` + 11 次新会话接力）与 **907 步**原始轨迹复核：

- **95.5%** 综合缓存命中率（`145.5M / 152.3M` 输入 Token）
- 累计净省 **25.0M** 等效未缓存输入 Token（**53.7%**，实耗 `21.6M` vs 基线 `46.6M`）

<details>
<summary>省流计算口径说明</summary>

- **折算权重**：未缓存输入按 `1.0×`、缓存读取按 `0.1×` 折算（对齐 Gemini 2.5 / 3 与 Claude 90% 缓存读取折扣，不含输出 Token）。
- **净值核算**：实际消耗包含压缩/续接后的全部后续步骤及 `/compact` 本身的 checkpoint 成本；基线按「若未干预，在触发前上下文体积上继续执行相同步骤」逐段计算，并在遇到后续 checkpoint 时自动截断。

</details>

## 触发规则

所有阈值与开关均可在右侧面板或对话内随时修改：

| 会话状态 | 默认条件 | 处理动作 |
| :--- | :--- | :--- |
| 轻量 / 健康热缓存 | 上下文 `< 100K`，或 `100K–300K` 且空闲 `< 45 分钟` | 原样放行，零打扰 |
| 冷缓存失效 | 空闲 `>= 45 分钟` 且上下文 `>= 100K` | 原窗 0 消耗拦截，按原生 `@会话` 引用续接新会话 |
| 热缓存超上限 | 上下文 `>= 300K` | 回合结束由可开关的 Windows 桌面助手原地执行原生 `/compact`（关闭或不可用时自动回退插件接力） |

## 核心特点

- **热缓存原生原地 `/compact`（独立开关）**：Windows 下由本机 UI Automation 助手在回合结束且输入框为空时原地触发官方 `/compact`——不跳新窗、保留活运行态、不碰剪贴板，正在打字时自动让位。
- **冷缓存 `@会话` 接力与完整拼接历史**：原窗 0 Token 拦截、0 额外总结模型调用；切到新会话后默认自动归档原会话（不占侧边栏、不丢记录），支持在右侧面板一键跨段搜索和回看完整历史链。
- **真实省流与账号/模型缓存隔离**：按「账号 + 模型」独立追踪缓存计时，面板实时展示上下文进度、缓存命中率、空闲计时，以及基于真实轨迹核算的净省（或多花）数据。
- **30 种语言、零依赖、全本地 fail-open**：纯 Node.js ESM（`>= 20`），无外部依赖、不上传数据；自动跳过子智能体、轮次中途与斜杠指令，异常一律放行不丢输入。

## 平台支持

| 平台 | 冷缓存 `@会话` 接力、侧边面板与拼接历史 | 热缓存原生原地 `/compact` |
| :--- | :--- | :--- |
| Windows | 支持 | 支持（可随时开关） |
| macOS / Linux | 支持 | 自动回退插件接力模式 |

## 快速安装

需本机已安装 Antigravity App 与 `Node.js >= 20`：

```bash
git clone https://github.com/xiaobang1010/agy-auto-context.git
cd agy-auto-context && node ./scripts/install-local.mjs
```

安装脚本会同步至 `~/.gemini/config/plugins/agy-auto-context/`，不修改 `~/.gemini/config/config.json`。重载插件或重启客户端后即可在右上角工具栏看到 **Dynamic Context** 图标。

- **更新**：`git pull && node ./scripts/install-local.mjs` 后重载插件。
- **卸载**：删除 `~/.gemini/config/plugins/agy-auto-context` 目录并重载插件。

## 使用与测试

- **右侧状态面板**：点击右上角圆环图标查看缓存命中率、净省流、拼接历史，随时开关功能或调整阈值。
- **对话内指令**：直接让助手查看状态、修改阈值/开关/语言，或立即手动交接当前会话（内置 `auto-context` 技能）。
- **运行测试**：`npm test`
