import { z } from 'zod';
import type { Config } from './config.ts';
import type { Message, Reply } from './qq.ts';

const DEFAULT_SYSTEM_PROMPT =
  '你是「今天吃什么」QQ 群的饭搭子助手。用简短、口语化、轻松的中文回复，每次只说 1 到 2 句话（60 字以内）。不要使用 Markdown、分点列表或“随时问我”等客服套话。不要编造机器人指令，对方真纠结吃什么时可顺口提一句直接发「吃什么」开房抽，或者发 /help。遇到写长文、写代码等无关请求，一句话幽默拒绝。';

const MAX_INPUT_CHARS = 500;

const contentPart = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
});

const chatCompletion = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z
          .object({
            content: z.union([z.string(), z.array(contentPart), z.null()]).optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return chars.slice(0, Math.max(1, maxChars - 1)).join('') + '…';
}

function cleanReply(raw: string, maxChars: number): string {
  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!stripped) return '';
  return truncateChars(stripped, maxChars);
}

export class Llm {
  private baseUrl: string;
  private apiKey?: string;
  private model: string;
  private systemPrompt: string;
  private maxTokens: number;
  private maxChars: number;
  private timeoutMs: number;
  private userLimit: number;
  private groupLimit: number;
  private windowMs: number;
  private maxConcurrency: number;
  private http: typeof fetch;
  private now: () => number;
  private userHits = new Map<string, number[]>();
  private groupHits = new Map<string, number[]>();
  private inFlight = 0;

  constructor(config: Config, http = fetch, now = () => Date.now()) {
    if (!config.LLM_BASE_URL || !config.LLM_MODEL) {
      throw new Error('LLM_BASE_URL and LLM_MODEL are required');
    }
    this.baseUrl = config.LLM_BASE_URL.replace(/\/+$/, '');
    this.apiKey = config.LLM_API_KEY;
    this.model = config.LLM_MODEL;
    this.systemPrompt = config.LLM_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT;
    this.maxTokens = config.LLM_MAX_TOKENS;
    this.maxChars = config.LLM_MAX_CHARS;
    this.timeoutMs = config.LLM_TIMEOUT_MS;
    this.userLimit = config.LLM_USER_LIMIT;
    this.groupLimit = config.LLM_GROUP_LIMIT;
    this.windowMs = config.LLM_WINDOW_SEC * 1000;
    this.maxConcurrency = config.LLM_MAX_CONCURRENCY;
    this.http = http;
    this.now = now;
  }

  private pruneBucket(map: Map<string, number[]>, key: string, cutoff: number): number[] {
    const prev = map.get(key);
    if (!prev) return [];
    const active = prev.filter((t) => t > cutoff);
    if (active.length === 0) map.delete(key);
    else if (active.length !== prev.length) map.set(key, active);
    return active;
  }

  private checkRateLimit(m: Message): string | undefined {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const userKey = `${m.group ?? 'c2c'}:${m.user}`;
    const userBucket = this.pruneBucket(this.userHits, userKey, cutoff);
    if (userBucket.length >= this.userLimit) {
      return '聊太快啦，请稍后再 @ 我。';
    }
    let groupBucket: number[] | undefined;
    if (m.group) {
      groupBucket = this.pruneBucket(this.groupHits, m.group, cutoff);
      if (groupBucket.length >= this.groupLimit) {
        return '本群聊得太热啦，请稍后再 @ 我。';
      }
    }
    userBucket.push(now);
    this.userHits.set(userKey, userBucket);
    if (m.group && groupBucket) {
      groupBucket.push(now);
      this.groupHits.set(m.group, groupBucket);
    }
    return undefined;
  }

  async reply(m: Message): Promise<Reply> {
    const prompt = truncateChars(m.text.trim(), MAX_INPUT_CHARS);
    if (!prompt) return { text: '在呢，发「吃什么」可以直接开房，或发 /help 查看指令。' };

    if (this.inFlight >= this.maxConcurrency) {
      return { text: '正在回复其他消息，请稍后再试。' };
    }
    const limited = this.checkRateLimit(m);
    if (limited) return { text: limited };

    this.inFlight++;
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
      const res = await this.http(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: this.systemPrompt },
            { role: 'user', content: prompt },
          ],
          max_tokens: this.maxTokens,
          stream: false,
        }),
      });
      if (!res.ok) {
        console.warn('LLM 请求失败', res.status);
        return { text: '刚刚走神了，没听清，稍后再 @ 我试试。' };
      }
      const parsed = chatCompletion.safeParse(await res.json());
      if (!parsed.success) {
        console.warn('LLM 响应格式异常');
        return { text: '刚刚走神了，没听清，稍后再 @ 我试试。' };
      }
      const choice = parsed.data.choices?.[0];
      const rawContent = choice?.message?.content;
      const text =
        typeof rawContent === 'string'
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent.map((p) => p.text ?? '').join('')
            : '';
      let cleaned = cleanReply(text, this.maxChars);
      if (!cleaned) {
        return { text: '刚刚没想好怎么接话，不如直接发「吃什么」开一局？' };
      }
      if (choice?.finish_reason === 'length' && !/[。！？!?…~～]$/.test(cleaned)) {
        cleaned = truncateChars(cleaned + '…', this.maxChars);
      }
      return { text: cleaned };
    } catch (e) {
      console.warn('LLM 请求异常', e instanceof Error ? e.name : 'unknown');
      return { text: '刚刚走神了，没听清，稍后再 @ 我试试。' };
    } finally {
      this.inFlight--;
    }
  }
}
