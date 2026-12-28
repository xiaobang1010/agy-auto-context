# 动态上下文（Dynamic Context）

[![CI](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml/badge.svg)](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-2563eb)](#快速安装)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) | 简体中文

别再让冷缓存暴击和 300K+ 失控长对话白白吃干你的 5 小时额度与周额度，也别再被虚标的「伪高缓存命中率」误导。**动态上下文**是一个零第三方依赖、纯本地运行的 Antigravity App 插件：一方面在热缓存超上限时于回合结束原地执行原生 `/compact`、在冷缓存空闲时零额外消耗按原生 `@会话` 接力新会话；另一方面直接逐行读取本地原始 `transcript.jsonl`，在工具栏面板精准呈现**不注水的真实缓存命中率**与**纳入输出权重的真实周额度倍率**。

![动态上下文预览](./assets/preview-zh.svg)

## 为什么更准：真实缓存命中率 & 周额度倍率实测

直接基于本机连续 **7 天 / 44 个会话 / 2,562 步**原始 `transcript.jsonl` 逐行实算（Gemini 4 Neon & Helium）：

| 核心指标 | 安装前（`839` 步） | 安装后（`1,723` 步） | 为什么敢说更真实 |
| :--- | :---: | :---: | :--- |
| **真实缓存命中率** | `90.5%` | **`94.8%`**（接管链 **`95.4%`**） | 严格按每步 `cache_read / (input + cache_read)` 本地实算并实时标出缓存重置，不把失效缓存或跨轮旧值混算成虚高假命中率 |
| **周额度倍率（含输出全量实算）** | `1.00×`（`42.9K`/步） | **`1.70×`**（`25.3K`/步） | 基于本机额度采样回归出的全量权重 `input : cache_read : output = 1 : 0.05 : 6`（含压缩摘要输出开销）统一核算，不靠「只算输入侧」虚标倍率；同模型 `Gemini Helium` 达 **`2.02×`**，11 段长接管链面板实时反事实交叉验证 **`1.69×`**，同等周额度把 ~`3 亿` 级别工作量撑到 **`5.1 亿+`** |

## 触发规则

所有阈值与开关均可在右侧面板或对话内随时修改：

| 会话状态 | 默认条件 | 处理动作 |
| :--- | :--- | :--- |
| 轻量 / 健康热缓存 | 上下文 `< 100K`，或 `100K–300K` 且空闲 `< 45 分钟` | 原样放行，零打扰 |
| 冷缓存失效 | 空闲 `>= 45 分钟` 且上下文 `>= 100K` | 原窗 0 消耗拦截，按原生 `@会话` 引用续接新会话 |
| 热缓存超上限 | 上下文 `>= 300K` | 回合结束由可开关的 Windows 桌面助手原地执行原生 `/compact`（关闭或不可用时自动回退插件接力） |

## 核心特点

- **真实缓存命中率 + 缓存重置即时预警**：直接从本地原始 `transcript.jsonl` 逐行核算 `cache_read_tokens / (input_tokens + cache_read_tokens)`，命中率突降或发生缓存重置时在面板即时高亮提示，拒绝黑盒估算。
- **全量口径「周额度倍率」与「本会话已省」**：将业务输出与压缩摘要输出一并按实测权重计入总账，面板实时展示「本会话已省」与「周额度倍率（`N.NN×`）」，让你一眼看清省下来的到底值多少真实周额度。
- **热缓存原生原地 `/compact`（独立开关）**：Windows 下由本机 UI Automation 助手在回合结束且输入框为空时原地触发官方 `/compact`——不跳新窗、保留活运行态、不碰剪贴板，正在打字时自动让位。
- **冷缓存 `@会话` 接力与完整拼接历史**：原窗 0 Token 拦截、0 额外总结模型调用；切到新会话后默认自动归档原会话（不占侧边栏、不丢记录），支持在右侧面板一键跨段搜索和回看完整历史链。
- **按「账号 + 模型」严格隔离、30 种语言、零依赖**：切换账号或模型时各自独立计时，重启切号自动校验语言服务指纹不串号；纯 Node.js ESM（`>= 20`），无外部依赖、不上传数据，异常一律 fail-open 不丢输入。

## 平台支持

| 平台 | 真实命中率 / 周额度倍率面板、冷缓存 `@会话` 接力与拼接历史 | 热缓存原生原地 `/compact` |
| :--- | :--- | :--- |
| Windows | 支持 | 支持（可随时开关） |
| macOS / Linux | 支持 | 自动回退插件接力模式 |

## 快速安装

需本机已安装 Antigravity App 与 `Node.js >= 20`：

**方式一（最省事）：直接把仓库链接发给 Antigravity 助手**

> 帮我克隆并安装这个插件：`https://github.com/xiaobang1010/agy-auto-context`（运行 `node ./scripts/install-local.mjs`）

**方式二：终端手动安装**

```bash
git clone https://github.com/xiaobang1010/agy-auto-context.git
cd agy-auto-context && node ./scripts/install-local.mjs
```

安装脚本会干净同步至 `~/.gemini/config/plugins/agy-auto-context/`，不修改 `~/.gemini/config/config.json`。重载插件或重启客户端后即可在右上角工具栏看到 **Dynamic Context** 图标。

- **更新**：`git pull && node ./scripts/install-local.mjs` 后重载插件。
- **卸载**：删除 `~/.gemini/config/plugins/agy-auto-context` 目录并重载插件。

## 使用与测试

- **右侧状态面板**：点击右上角圆环图标查看真实缓存命中率、本会话已省、周额度倍率与拼接历史，随时开关功能或调整阈值。
- **对话内指令**：直接让助手查看状态、修改阈值/开关/语言，或立即手动交接当前会话（内置 `auto-context` 技能）。
- **运行测试**：`npm test`
