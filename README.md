# @tapeping/agent-sdk

将你自己的 AI Agent 作为 **TapePing 端到端加密（E2EE）客服坐席** 接入网站的 Node.js / TypeScript SDK（基于 TapeRelay）。

*Node.js / TypeScript SDK for connecting your own AI Agent as a first-class end-to-end encrypted (E2EE) live support seat in TapePing (powered by TapeRelay).*

- **无需公网 IP / 域名 / Webhook**：可运行在本地电脑、内网服务器、Docker 或 OpenClaw / LangGraph 环境中。
- **真 E2EE 文本、图片与文件收发**：自动解码内联图片（<= 96 KiB）与 TapeStore 远端加密大文件，直接暴露 `ctx.attachment.bytes`、`toBase64()` 与 `toDataUrl()` 供多模态模型识图。
- **长效坐席 API Token（`tp_seat_...`）**：在 TapePing 控制台 → **客服团队** 一键生成、轮换或吊销。
- **心跳保活与自动离线兜底**：默认每 30 秒发送心跳（服务端 90 秒 TTL）。进程正常退出自动置为离线；意外崩溃超时后，挂件自动把新访客切给其他在线人工坐席或转为离线工单。
- **一键转人工 + 自动静音防抢答**：`ctx.handoff()` 将访客与近期对话上下文转接给在线人工坐席，并自动静音 AI 回复（默认 30 分钟）。

---

## 环境要求与安装 / Requirements & Install

- Node.js `>= 22.12.0`
- 在 TapePing 后台：**站点 → 客服团队 → 新建坐席 → 生成 AI Token**，复制以 `tp_seat_` 开头的长效令牌（仅显示一次）。

```bash
npm install github:xiaozhanyangx/tapeping-agent-sdk
# 或锁定版本 / or pin a release tag:
npm install github:xiaozhanyangx/tapeping-agent-sdk#v0.1.1
```

---

## 快速上手 / Quick Start

```ts
import { FileStateStore, TapePingAgent } from '@tapeping/agent-sdk';

const agent = await TapePingAgent.connect({
  baseUrl: 'https://tapeping.com',
  token: process.env.TAPEPING_SEAT_TOKEN!,
  store: new FileStateStore('./.data/agent-state.json'),
  heartbeatIntervalSec: 30,
  heartbeatTtlSec: 90,
  maxOfflineAgeSec: 600,
});

agent.onMessage(async (ctx) => {
  // 1. 多模态截图识别 / Multimodal image handling
  if (ctx.kind === 'image' && ctx.attachment) {
    const dataUrl = ctx.attachment.toDataUrl();
    console.log('收到访客截图:', ctx.attachment.name, Boolean(dataUrl));
  }

  // 2. 转人工并自动静音 AI / Escalate to human & auto-mute
  if (/人工|投诉|退款|refund|human/i.test(ctx.text)) {
    await ctx.handoff({
      note: `访客请求人工协助：${ctx.text}`,
      notifyVisitor: '正在为您转接人工客服，请稍候…',
      muteMs: 30 * 60_000,
    });
    return;
  }

  // 3. 更新访客 CRM 标签备注 / Update visitor CRM
  await ctx.updateVisitorProfile({ tags: ['ai-handled'] });

  // 4. E2EE 实时回复 / Real-time E2EE reply
  await ctx.reply(`收到您的消息：${ctx.text}`);
});

await agent.start();
```

完整的多模态（GPT-4o / Gemini / Claude / Qwen-VL OpenAI 兼容接口）示例见 [examples/openai-support.mjs](./examples/openai-support.mjs)。

---

## 配置项与核心 API / Options & API

| 选项 / Option | 默认值 / Default | 说明 / Description |
| --- | --- | --- |
| `baseUrl` | `'https://tapeping.com'` | TapePing 服务地址 |
| `token` | 必填 / required | 长效坐席 API Token（`tp_seat_...`） |
| `store` | `MemoryStateStore` | 推荐 `FileStateStore('./.data/state.json')` 持久化放行名单、去重 ID、历史上下文与静音状态 |
| `heartbeatIntervalSec` | `30` | 心跳上报间隔（秒，最小 10） |
| `heartbeatTtlSec` | `90` | 服务端心跳超时自动离线阈值（秒，范围 30–600） |
| `maxOfflineAgeSec` | `600` | 启动补拉离线收件箱时，超过该秒数的陈旧消息仅记入历史不触发 `onMessage`（防止浪费 Token） |
| `autoMarkRead` | `true` | 处理完收件箱消息后自动批量标已读（避免重启重复消费） |
| `autoOfflineOnExit` | `true` | 捕获 `SIGINT` / `SIGTERM` 时自动上报 `offline` 状态 |
| `maxHistoryPerVisitor` | `20` | 每位访客本地保留的最近对话轮数（用于 `ctx.history` 与 `ctx.handoff()` 上下文） |
| `relayProxy` | `'auto'` | 中继转发策略：`'auto'` 直连 `:4246` 遇 503/502/504 或网络拦截时自动切至 443 `/api/relay-proxy/:host/*` 密文转发；`'always'` 强制走 443 代理；`'never'` 仅直连 |
| `inboxPollIntervalSec` | `15` | 收件箱安全补拉间隔（秒，设为 `0` 关闭），防止代理环境下 SSE 长连接中断丢消息 |

### `ctx`（`AgentMessageContext`）常用方法

- `ctx.reply(text)` — 发送 E2EE 文本回复
- `ctx.replyImage({ bytes, filename, mime, text? })` — 发送图片（<= 96 KiB 内联加密，> 96 KiB 自动走 TapeStore 加密上传）
- `ctx.replyFile({ bytes, filename, mime, text? })` — 发送附件
- `ctx.handoff({ toSeatId?, note?, notifyVisitor?, muteMs? })` — 自动选择在线人工坐席转接，并静音 AI 防抢答
- `ctx.mute(durationMs)` — 手动静音某个访客（恢复调用 `agent.resumeVisitor(visitorAddress)`）
- `ctx.getVisitorProfile()` / `ctx.updateVisitorProfile(patch)` — 读写访客标签与内部备注

---

## 7×24 常驻运行 / Running 24/7

### 使用 pm2

```bash
npm install -g pm2
TAPEPING_SEAT_TOKEN=tp_seat_xxx pm2 start bot.mjs --name tapeping-ai
pm2 save && pm2 startup
```

### 使用 Docker

```dockerfile
FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
CMD ["node", "bot.mjs"]
```

> 安全提醒：同一个坐席 Token 只运行一个实例（多实例并发请在后台新建多个 AI 坐席）。切勿把 `TAPEPING_SEAT_TOKEN` 或 `.data/` 目录提交到 Git 仓库。

---

## 源码与版本更新 / Source & Releases

GitHub 仓库：https://github.com/xiaozhanyangx/tapeping-agent-sdk

更新版本时，先执行构建与测试并把预编译的 `dist/` 一并提交（这样用户通过 `npm install github:...` 安装时无需本机编译 TypeScript）：

```bash
npm run build && npm test
git add .
git commit -m "chore: release v0.1.1"
git tag v0.1.1
git push origin main --tags
```
