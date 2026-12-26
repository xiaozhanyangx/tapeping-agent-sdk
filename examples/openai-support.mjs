import { FileStateStore, TapePingAgent } from '../dist/index.js';

const TAPEPING_URL = process.env.TAPEPING_URL || 'https://tapeping.com';
const TAPEPING_SEAT_TOKEN = process.env.TAPEPING_SEAT_TOKEN;
const LLM_API_BASE = (process.env.LLM_API_BASE || 'https://api.openai.com/v1').replace(/\/$/, '');
const LLM_API_KEY = process.env.LLM_API_KEY;
const LLM_MODEL = process.env.LLM_MODEL || 'gpt-4o-mini';

if (!TAPEPING_SEAT_TOKEN || !LLM_API_KEY) {
  console.error('Please set TAPEPING_SEAT_TOKEN and LLM_API_KEY');
  process.exit(1);
}

const agent = await TapePingAgent.connect({
  baseUrl: TAPEPING_URL,
  token: TAPEPING_SEAT_TOKEN,
  store: new FileStateStore('./.data/tapeping-agent-state.json'),
  heartbeatIntervalSec: 30,
  heartbeatTtlSec: 90,
  maxOfflineAgeSec: 600,
});

agent.onStateChange((state, detail) => {
  console.log(`[TapePingAgent] state=${state}${detail ? ` (${detail})` : ''}`);
});

agent.onError((err) => {
  console.error('[TapePingAgent] error:', err.message);
});

agent.onVisitorJoin(async (ctx) => {
  console.log(`[Join] ${ctx.visitorName || ctx.visitorAddress}`);
});

agent.onMessage(async (ctx) => {
  // 1. Escalate refund/human requests immediately
  if (/转人工|人工客服|退款|投诉|refund|human agent/i.test(ctx.text)) {
    try {
      const res = await ctx.handoff({
        note: `AI 自动转接：访客提到「${ctx.text.slice(0, 120)}」`,
        notifyVisitor: '好的，已为您转接人工客服，请稍候。',
        muteMs: 30 * 60_000,
      });
      console.log(`[Handoff] -> ${res.targetSeat.displayName} (${res.transferId})`);
      return;
    } catch (err) {
      await ctx.reply('当前暂无其他在线人工坐席，我会继续为您解答或协助提交工单。');
    }
  }

  // 2. Build multimodal prompt (supports visitor screenshots!)
  const userContent =
    ctx.kind === 'image' && ctx.attachment?.toDataUrl()
      ? [
          { type: 'text', text: ctx.text || '请查看访客发送的截图并给出排查建议' },
          { type: 'image_url', image_url: { url: ctx.attachment.toDataUrl() } },
        ]
      : ctx.text;

  const messages = [
    {
      role: 'system',
      content: 'You are a concise, helpful customer support agent. Answer in the visitor’s language.',
    },
    ...ctx.history.slice(-10).map((turn) => ({
      role: turn.direction === 'incoming' ? 'user' : 'assistant',
      content: turn.text,
    })),
    { role: 'user', content: userContent },
  ];

  const llmRes = await fetch(`${LLM_API_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${LLM_API_KEY}`,
    },
    body: JSON.stringify({ model: LLM_MODEL, messages, temperature: 0.4 }),
  });
  const json = await llmRes.json();
  const replyText = json?.choices?.[0]?.message?.content?.trim();
  if (replyText) {
    await ctx.reply(replyText);
  }
});

await agent.start();
console.log(`AI seat online: ${agent.seat.displayName} (${agent.account})`);
