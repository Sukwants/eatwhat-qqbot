import { z } from 'zod';
import type { Config } from './config.ts';
import {
  buildEvolutionPrompt,
  parseEvolutionOps,
  type GroupMemory,
} from './memory.ts';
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

const embeddingResponse = z.object({
  data: z.array(z.object({ embedding: z.array(z.number()).min(1) })),
});

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return chars.slice(0, Math.max(1, maxChars - 1)).join('') + '…';
}

function cleanReply(raw: string, maxChars: number): string {
  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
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
  private embeddingModel?: string;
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
  private memory?: GroupMemory;
  private userHits = new Map<string, number[]>();
  private groupHits = new Map<string, number[]>();
  private evolvingGroups = new Set<string>();
  private inFlight = 0;

  constructor(config: Config, http = fetch, now = () => Date.now(), memory?: GroupMemory) {
    if (!config.LLM_BASE_URL || !config.LLM_MODEL) {
      throw new Error('LLM_BASE_URL and LLM_MODEL are required');
    }
    this.baseUrl = config.LLM_BASE_URL.replace(/\/+$/, '');
    this.apiKey = config.LLM_API_KEY;
    this.model = config.LLM_MODEL;
    this.embeddingModel = config.LLM_EMBEDDING_MODEL;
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
    this.memory = memory;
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

  private async complete(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    maxTokens: number,
    timeoutMs = this.timeoutMs,
  ): Promise<{ text: string; finishReason?: string | null } | undefined> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const res = await this.http(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
      body: JSON.stringify({
        model: this.model,
        messages,
        max_tokens: maxTokens,
        stream: false,
      }),
    });
    if (!res.ok) {
      console.warn('LLM 请求失败', res.status);
      return undefined;
    }
    const parsed = chatCompletion.safeParse(await res.json());
    if (!parsed.success) {
      console.warn('LLM 响应格式异常');
      return undefined;
    }
    const choice = parsed.data.choices?.[0];
    const rawContent = choice?.message?.content;
    const text =
      typeof rawContent === 'string'
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent.map((p) => p.text ?? '').join('')
          : '';
    return { text, finishReason: choice?.finish_reason };
  }

  private async embed(texts: string[]): Promise<number[][] | undefined> {
    if (!this.embeddingModel || texts.length === 0) return undefined;
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
      const res = await this.http(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 8000)),
        redirect: 'error',
        body: JSON.stringify({ model: this.embeddingModel, input: texts }),
      });
      if (!res.ok) return undefined;
      const parsed = embeddingResponse.safeParse(await res.json());
      if (!parsed.success || parsed.data.data.length !== texts.length) return undefined;
      return parsed.data.data.map((d) => d.embedding);
    } catch {
      return undefined;
    }
  }

  async evolve(group: string): Promise<void> {
    if (!this.memory || this.evolvingGroups.has(group)) return;
    if (this.inFlight >= this.maxConcurrency) return;
    const snapshot = this.memory.snapshotForEvolution(group);
    if (!snapshot) return;
    this.evolvingGroups.add(group);
    this.inFlight++;
    try {
      const prompt = buildEvolutionPrompt(snapshot.active, snapshot.pending);
      const result = await this.complete(
        [
          {
            role: 'system',
            content: '你是记忆整理器，严格按要求只输出 ADD/EXPIRE/REINFORCE 指令行或 NONE。',
          },
          { role: 'user', content: prompt },
        ],
        Math.max(256, this.maxTokens),
        Math.max(this.timeoutMs, 60_000),
      );
      if (!result) return;
      const ops = parseEvolutionOps(result.text);
      const addContents = Array.from(
        new Set(ops.filter((op) => op.type === 'add').map((op) => op.content)),
      );
      let embeddings: Map<string, number[]> | undefined;
      if (addContents.length > 0 && this.embeddingModel) {
        const vecs = await this.embed(addContents);
        if (vecs) {
          embeddings = new Map(addContents.map((text, i) => [text, vecs[i]]));
        }
      }
      this.memory.applyEvolution(group, ops, snapshot.pending.length, embeddings);
    } catch (e) {
      console.warn('LLM 记忆演化异常', e instanceof Error ? e.name : 'unknown');
    } finally {
      this.inFlight--;
      this.evolvingGroups.delete(group);
    }
  }

  async reply(m: Message): Promise<Reply> {
    const prompt = truncateChars(m.text.trim(), MAX_INPUT_CHARS);
    if (!prompt) return { text: '在呢，发「吃什么」可以直接开房，或发 /help 查看指令。' };

    if (this.inFlight >= this.maxConcurrency) {
      return { text: '正在回复其他消息，请稍后再试。' };
    }
    const limited = this.checkRateLimit(m);
    if (limited) return { text: limited };

    let shouldEvolve = false;
    this.inFlight++;
    try {
      let systemContent = this.systemPrompt;
      const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
      if (this.memory && m.group) {
        const qVec = this.embeddingModel ? (await this.embed([prompt]))?.[0] : undefined;
        const { items, recent } = this.memory.recall(m.group, prompt, { queryEmbedding: qVec });
        if (items.length > 0) {
          systemContent +=
            '\n\n[本群近期记忆，仅供自然参考，不要刻意复读]\n' +
            items.map((item) => `- ${item.content}`).join('\n');
        }
        for (const turn of recent) {
          history.push({ role: 'user', content: turn.user });
          history.push({ role: 'assistant', content: turn.reply });
        }
      }

      const result = await this.complete(
        [
          { role: 'system', content: systemContent },
          ...history,
          { role: 'user', content: prompt },
        ],
        this.maxTokens,
      );
      if (!result) {
        return { text: '刚刚走神了，没听清，稍后再 @ 我试试。' };
      }
      let cleaned = cleanReply(result.text, this.maxChars);
      if (!cleaned) {
        return { text: '刚刚没想好怎么接话，不如直接发「吃什么」开一局？' };
      }
      if (result.finishReason === 'length' && !cleaned.endsWith('…')) {
        cleaned = truncateChars(cleaned + '…', this.maxChars);
      }
      if (this.memory && m.group) {
        shouldEvolve = this.memory.recordTurn(m.group, prompt, cleaned, m.user);
      }
      return { text: cleaned };
    } catch (e) {
      console.warn('LLM 请求异常', e instanceof Error ? e.name : 'unknown');
      return { text: '刚刚走神了，没听清，稍后再 @ 我试试。' };
    } finally {
      this.inFlight--;
      if (shouldEvolve && m.group) {
        void this.evolve(m.group);
      }
    }
  }
}
