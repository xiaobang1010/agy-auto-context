# 动态上下文（Dynamic Context）

[![CI](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml/badge.svg)](https://github.com/xiaobang1010/agy-auto-context/actions/workflows/test.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-2563eb)](#快速安装)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) | 简体中文

别再让冷缓存暴击和 300K+ 失控长对话白白吃干你的 5 小时额度与周额度。**动态上下文**是一个零第三方依赖的 Antigravity App 插件：热缓存达上限时在回合结束自动原地执行原生 `/compact`，冷缓存空闲时零额外模型开销按原生 `@会话` 方式接力新会话，并在工具栏面板基于原始日志精准呈现真实缓存命中率与省流数据。

![动态上下文预览](./assets/preview-zh.svg)

## 7 天真实前后实测

直接统计本机连续 **7 天 / 41 个会话 / 2,375 步**原始 `transcript.jsonl`（Gemini 4 Neon & Helium）：

| 实测指标 | 安装前（`839` 步） | 安装后（`1,536` 步） | 真实变化 |
| :--- | :---: | :---: | :--- |
| **真实缓存命中率**（原始日志实算） | `90.5%` | **`95.0%`**（接管链 **`95.5%`**） | 未命中率砍掉近一半 |
| **每步未缓存输入**（最吃套餐额度） | `21.5K` | **`7.8K`** | **`-63.7%`** |
| **100K+ 冷缓存暴击** | `51` 次（`13.25M` 未缓存） | **`12`** 次（`1.87M` 未缓存） | 步均频次 **`-87%`** |
| **平均上下文 / 峰值** | `224.9K`（峰值 `512K`） | **`154.6K`**（封顶 `338K`） | 杜绝 500K 失控膨胀 |
| **同等 5h / 周额度可支撑步数** | `839` 步 | **`~1,470` 步** | **额度续航拉长 `~1.75×`** |

换算成套餐体验（按 Gemini 4 消耗权重估算）：**原本撑 ~3 亿级别对话量就见底的周额度，实测能用出 `5 亿+` 的实际开发工作量**（单独看同模型 `Gemini Helium (High)` 安装前后对比，同等额度步数更是直接拉长到 **`2.1×`**）。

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
- **真实缓存命中率与账号/模型隔离**：直接按原始 `cache_read_tokens / (input_tokens + cache_read_tokens)` 精准计算并即时标出缓存重置，按「账号 + 模型」独立计时，省流核算同步对齐各模型真实缓存倍率。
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

- **右侧状态面板**：点击右上角圆环图标查看真实缓存命中率、省流统计与拼接历史，随时开关功能或调整阈值。
- **对话内指令**：直接让助手查看状态、修改阈值/开关/语言，或立即手动交接当前会话（内置 `auto-context` 技能）。
- **运行测试**：`npm test`
