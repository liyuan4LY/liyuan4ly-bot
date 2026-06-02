// ============================================================
// liyuan4ly-bot Worker —— 阶段 4.5: Cron Triggers 主动推送
// ============================================================
// 路由设计：
//   GET  /              → "Hello LIYUAN!"
//   POST /telegram      → Telegram webhook → 读历史 → 调 Claude → 写回
//   其他                → 404
//
// 特殊命令：
//   /clear              → 清空当前对话历史
//
// Cron Triggers (UTC 时间):
//   0 0 * * *           → 北京 8:00 早安推送
//   10 14 * * *         → 北京 22:10 晚间推送
// ============================================================

// 对话历史最多保留多少条（messages 数组长度,必须为偶数以保 user/assistant 配对）
const MAX_HISTORY_MESSAGES = 20;

// system prompt:Bot 的人设(单独提取便于 cache_control 标记)
const SYSTEM_PROMPT = '你是 LIYUAN 的私人 AI 伙伴。说话简洁、自然、带点幽默,中文为主。回复控制在 100 字以内,避免冗长说教。';

// Cron 主动推送的 prompt(以 user 身份提供指引,让 Claude 生成开场白)
const MORNING_PROMPT = '说一句简短的早安开场,可以问候、问计划、关心健康,但不要寒暄套话。30 字以内。';
const EVENING_PROMPT = '说一句简短的晚间开场,可以聊聊今天怎么样、最近的心情、轻松的话题。30 字以内。';

// Telegram Update 的最小类型描述（只列我们用到的字段）
interface TelegramUpdate {
	update_id: number;
	message?: {
		message_id: number;
		chat: { id: number };
		text?: string;
	};
}

// Claude Messages API 响应的最小类型描述
interface ClaudeResponse {
	id: string;
	type: 'message';
	role: 'assistant';
	model: string;
	content: Array<{ type: 'text'; text: string }>;
	stop_reason: string;
	usage: {
		input_tokens: number;
		output_tokens: number;
	};
}

// 对话消息的类型(messages 数组里的元素)
interface ChatMessage {
	role: 'user' | 'assistant';
	content: string;
}

// 调 Claude Messages API,返回纯文本回复
// messages 是包含历史 + 当前 user 消息的完整对话数组
async function callClaude(env: Env, messages: ChatMessage[]): Promise<string> {
	const response = await fetch('https://api.anthropic.com/v1/messages', {
		method: 'POST',
		headers: {
			'x-api-key': env.ANTHROPIC_API_KEY,
			'anthropic-version': '2023-06-01',
			'content-type': 'application/json',
		},
		body: JSON.stringify({
			model: 'claude-sonnet-4-6',
			max_tokens: 1024,
			// system 用结构化形式 + cache_control,让 Anthropic 服务器缓存这部分
			// 5 分钟内重复请求时只收 1/10 input token 钱
			system: [
				{
					type: 'text',
					text: SYSTEM_PROMPT,
					cache_control: { type: 'ephemeral' },
				},
			],
			messages,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(`Claude API error ${response.status}: ${errorText}`);
	}

	const data = (await response.json()) as ClaudeResponse;
	return data.content[0].text;
}

// KV 里存对话历史的 key 格式
function historyKey(chatId: number): string {
	return `chat:${chatId}:history`;
}

// 从 KV 读历史(没有则返回空数组)
async function loadHistory(env: Env, chatId: number): Promise<ChatMessage[]> {
	const stored = await env.CHAT_KV.get(historyKey(chatId));
	if (stored === null) return [];
	return JSON.parse(stored) as ChatMessage[];
}

// 截断历史保留最近 N 条(保证首条是 user 以满足 messages API 要求)
function truncateHistory(history: ChatMessage[]): ChatMessage[] {
	if (history.length <= MAX_HISTORY_MESSAGES) return history;
	let trimmed = history.slice(-MAX_HISTORY_MESSAGES);
	// 截后首条若不是 user(意味着切到了 assistant 中间),再砍一条
	if (trimmed[0].role !== 'user') trimmed = trimmed.slice(1);
	return trimmed;
}

// 写回 KV
async function saveHistory(env: Env, chatId: number, history: ChatMessage[]): Promise<void> {
	await env.CHAT_KV.put(historyKey(chatId), JSON.stringify(history));
}

// 清空 KV 里的历史
async function clearHistory(env: Env, chatId: number): Promise<void> {
	await env.CHAT_KV.delete(historyKey(chatId));
}

// 调 Telegram sendMessage 发回复
async function sendTelegram(env: Env, chatId: number, text: string): Promise<void> {
	await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ chat_id: chatId, text }),
	});
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);

		// 路由 1：GET / → 首页
		if (url.pathname === '/' && request.method === 'GET') {
			return new Response('Hello LIYUAN!');
		}

		// 路由 2：POST /telegram → Telegram webhook 入口
		if (url.pathname === '/telegram' && request.method === 'POST') {
			// 校验 secret_token：只接受 Telegram 真正的推送
			// Telegram 在 setWebhook 时记录这个 secret,之后每次 POST 都会带在 header 里
			const got = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
			if (got !== env.TELEGRAM_WEBHOOK_SECRET) {
				console.log(`[telegram] forbidden: bad secret_token`);
				return new Response('forbidden', { status: 403 });
			}

			// 解析 Telegram 推来的 JSON
			const update = (await request.json()) as TelegramUpdate;

			// 提取 message：可能不存在（比如是 callback_query），那就直接返回 ok 不处理
			const message = update.message;
			if (!message || !message.text) {
				return new Response('ok');
			}

			const chatId = message.chat.id;
			const userText = message.text;

			// 打日志：方便我们在 wrangler tail / Observability 里看到 chat_id 和文本
			console.log(`[telegram] chat_id=${chatId} text=${userText}`);

			// 白名单校验：只有 OWNER_CHAT_ID 能触发 Claude 调用（防陌生人烧 token）
			if (String(chatId) !== env.OWNER_CHAT_ID) {
				console.log(`[telegram] rejected unknown chat_id=${chatId}`);
				return new Response('ok'); // 仍返回 ok 避免 Telegram 重试
			}

			// 特殊命令 /clear：清空对话历史,不调 Claude
			if (userText === '/clear') {
				await clearHistory(env, chatId);
				await sendTelegram(env, chatId, '🧹 对话历史已清空,我们重新开始吧。');
				return new Response('ok');
			}

			// 读对话历史,append 当前 user 消息,截断到 MAX_HISTORY_MESSAGES
			let history = await loadHistory(env, chatId);
			history.push({ role: 'user', content: userText });
			history = truncateHistory(history);

			// 调 Claude 拿回复（失败时给用户明确提示,且不污染历史）
			let replyText: string;
			try {
				replyText = await callClaude(env, history);
			} catch (err) {
				console.error(`[claude] error:`, err);
				await sendTelegram(env, chatId, '⚠️ 出错了,稍后再聊。');
				return new Response('ok');
			}

			// 成功:把 Claude 的回复也加进历史,写回 KV
			history.push({ role: 'assistant', content: replyText });
			await saveHistory(env, chatId, history);

			// 发回 Telegram
			await sendTelegram(env, chatId, replyText);

			// 返回 200 告诉 Telegram "我收到了，不要重发"
			return new Response('ok');
		}

		// 兜底：未匹配的路径返回 404
		return new Response('Not Found', { status: 404 });
	},

	// ========================================================
	// scheduled 入口:Cron Triggers 调用这里
	// 没有 Request/Response,不返回任何东西,fire-and-forget
	// ========================================================
	async scheduled(event, env, _ctx): Promise<void> {
		console.log(`[cron] triggered: ${event.cron}`);

		const chatId = Number(env.OWNER_CHAT_ID);

		// 根据是哪条 cron 选不同的 prompt
		let proactivePrompt: string;
		if (event.cron === '0 0 * * *') {
			proactivePrompt = MORNING_PROMPT;
		} else if (event.cron === '10 14 * * *') {
			proactivePrompt = EVENING_PROMPT;
		} else {
			console.warn(`[cron] unknown cron expression: ${event.cron}`);
			return;
		}

		// 读历史(主动消息也接到对话上下文里,Claude 看得到之前聊过什么)
		let history = await loadHistory(env, chatId);
		history.push({ role: 'user', content: proactivePrompt });
		history = truncateHistory(history);

		// 调 Claude 生成开场白
		let replyText: string;
		try {
			replyText = await callClaude(env, history);
		} catch (err) {
			console.error(`[cron] claude error:`, err);
			return; // cron 失败不发任何消息(避免 "出错了" 当早安推过去)
		}

		// 把 Claude 的开场白写回历史(以便你回复时上下文连贯)
		history.push({ role: 'assistant', content: replyText });
		await saveHistory(env, chatId, history);

		// 推送给你
		await sendTelegram(env, chatId, replyText);
		console.log(`[cron] sent to chat_id=${chatId}: ${replyText}`);
	},
} satisfies ExportedHandler<Env>;
