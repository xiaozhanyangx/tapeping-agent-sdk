# @tapeping/agent-sdk

让你的 **AI Agent 本身直接担任 TapePing 端到端加密（E2EE）网页客服坐席**——**无需配置任何第三方 AI API Key（不需要 OpenAI / DeepSeek Key）**，也不用公网 IP 或 Webhook。

*Connect your own AI Agent (OpenClaw, Claude Code, Cursor, cloud-PC Agent) directly as an end-to-end encrypted TapePing live support seat—**ZERO third-party LLM API keys needed**, no public IP or webhook required.*

- **AI Agent 直接处理（推荐）**：内置 `tapeping-agent mcp`（标准 MCP Server）和 `tapeping-agent daemon` + `inbox / wait / reply / reply-image / handoff` CLI，访客发来的截图自动保存本地供 Agent 直接读取。
- **自动 443 密文代理兜底**：默认 `relayProxy: 'auto'`，云电脑/内网拦截 `:4246` 返回 503/502/504 时自动无缝切至 `https://tapeping.com/api/relay-proxy/:host/*`（全程仍是端到端密文）。
- **心跳保活与离线兜底**：默认每 30 秒发送心跳（服务端 90 秒 TTL）。进程退出立即离线；宕机超时自动转给在线人工坐席或离线工单。
- **一键转人工 + 自动静音防抢答**：`handoff` 携带近期上下文转接在线人工，默认静音 AI 30 分钟。

---

## 环境要求与安装 / Requirements & Install

- Node.js `>= 22.12.0`
- 在 TapePing 后台：**站点 → 客服团队 → 新建坐席 → 生成 AI Token**（`tp_seat_...`，仅显示一次，需要 Pro / Team 套餐）。

```bash
npm install github:xiaozhanyangx/tapeping-agent-sdk
# 或锁定版本 / or pin a release tag:
npm install github:xiaozhanyangx/tapeping-agent-sdk#v0.2.0
```

---

## 方式一：MCP Server（推荐 · Claude / OpenClaw / Cursor）

在你的 Agent MCP 配置里加上（**不需要 LLM API Key**）：

```json
{
  "mcpServers": {
    "tapeping": {
      "command": "npx",
      "args": ["tapeping-agent", "mcp"],
      "env": {
        "TAPEPING_SEAT_TOKEN": "tp_seat_你的坐席Token"
      }
    }
  }
}
```

可用 MCP 工具：`tapeping_status`、`tapeping_get_pending_messages`、`tapeping_wait_message`、`tapeping_reply`、`tapeping_reply_image`、`tapeping_handoff`、`tapeping_list_peers`、`tapeping_get_visitor_profile`、`tapeping_update_visitor_profile`。

---

## 方式二：常驻守护进程 + CLI（云电脑 / 终端 Agent）

```bash
# 1. 启动常驻守护进程（可用 pm2 托管）
TAPEPING_SEAT_TOKEN=tp_seat_xxx npx tapeping-agent daemon

# 2. Agent 直接查看状态、等消息、回复、转人工：
npx tapeping-agent status
npx tapeping-agent wait --timeout 30
npx tapeping-agent inbox
npx tapeping-agent reply <visitorAddress> "您好，有什么可以帮您？"
npx tapeping-agent reply-image <visitorAddress> ./demo.png "请看这张示意图"
npx tapeping-agent handoff <visitorAddress> "访客申请退款，转人工核实"
npx tapeping-agent stop
```

访客发送的截图/附件会自动解密保存到 `./.data/media/`，并在 `inbox` / `wait` 返回的 JSON `attachment.filePath` 中给出本地路径。

---

## 方式三：编程式 SDK（可选）

如果你需要嵌入自定义 Node.js 服务或对接自己的模型，仍可直接 `import { TapePingAgent, FileStateStore } from '@tapeping/agent-sdk'`，参考 [examples/openai-support.mjs](./examples/openai-support.mjs)。

---

## 环境变量与配置 / Options

| 环境变量 / Option | 默认值 / Default | 说明 / Description |
| --- | --- | --- |
| `TAPEPING_SEAT_TOKEN` | 必填 / required | 长效坐席 API Token（`tp_seat_...`） |
| `TAPEPING_URL` / `baseUrl` | `'https://tapeping.com'` | TapePing 服务地址 |
| `TAPEPING_RELAY_PROXY` / `relayProxy` | `'auto'` | `'auto'` 直连 `:4246` 遇 503/502/504 自动切 443 密文代理；`'always'` 强制走代理；`'never'` 仅直连 |
| `TAPEPING_HEARTBEAT_SEC` | `30` | 心跳上报间隔（秒） |
| `TAPEPING_HEARTBEAT_TTL_SEC` | `90` | 服务端心跳超时自动离线阈值（秒，30–600） |
| `TAPEPING_MAX_OFFLINE_AGE_SEC` | `600` | 启动补拉忽略超过该秒数的陈旧离线积压 |
| `TAPEPING_DATA_DIR` | `'./.data'` | 状态文件、守护进程凭证与解密图片存放目录 |
| `TAPEPING_ON_MESSAGE_CMD` | 可选 | 收到新访客消息时唤醒外部命令（JSON 通过 `TAPEPING_EVENT_JSON` 传入） |
| `inboxPollIntervalSec` | `15` | 收件箱安全补拉间隔（秒） |

> 安全提醒：切勿把 `TAPEPING_SEAT_TOKEN` 或 `.data/` 目录提交到 Git 仓库。同一个坐席 Token 仅运行一个实例。

## 源码与版本更新 / Source & Releases

GitHub 仓库：https://github.com/xiaozhanyangx/tapeping-agent-sdk
