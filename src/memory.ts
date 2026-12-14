import type { Store } from './store.ts';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const STATE_TTL_MS = 90 * DAY_MS;
const SHORT_TERM_TTL_MS = 10 * MINUTE_MS;
const EXPIRED_RETENTION_MS = 30 * DAY_MS;
const FORGET_THRESHOLD = 0.15;
const MAX_STRENGTH_DAYS = 90;
const REINFORCE_FACTOR = 1.5;
const MAX_ACTIVE_ITEMS = 20;
const MAX_RECENT_TURNS = 6;
const MAX_FACT_CHARS = 60;
const SEMANTIC_HIT_THRESHOLD = 0.52;

export type MemoryItem = {
  id: number;
  content: string;
  importance: number;
  strength: number;
  createdAt: number;
  lastAccessedAt: number;
  validFrom: number;
  validUntil?: number;
  embedding?: number[];
};

export type Turn = {
  speaker?: string;
  user: string;
  reply: string;
  at: number;
};

export type GroupMemoryState = {
  nextId: number;
  items: MemoryItem[];
  recent: Turn[];
  pending: Turn[];
};

export type MemoryOp =
  | { type: 'add'; importance: number; content: string }
  | { type: 'expire'; id: number }
  | { type: 'reinforce'; id: number };

export function retention(item: MemoryItem, now: number): number {
  const elapsedDays = Math.max(0, now - item.lastAccessedAt) / DAY_MS;
  return Math.exp(-elapsedDays / Math.max(0.5, item.strength));
}

function bigrams(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const chars = Array.from(normalized);
  const set = new Set<string>();
  if (chars.length === 1) {
    set.add(chars[0]);
    return set;
  }
  for (let i = 0; i < chars.length - 1; i++) {
    set.add(chars[i] + chars[i + 1]);
  }
  return set;
}

const NEGATION_RE = /不|没|别|勿|禁|忌|过敏|讨厌|拒绝|戒/;

export function isDuplicateFact(a: string, b: string): boolean {
  if (a === b) return true;
  if (NEGATION_RE.test(a) !== NEGATION_RE.test(b)) return false;
  const setA = bigrams(a);
  const setB = bigrams(b);
  if (setA.size === 0 || setB.size === 0) return false;
  let hits = 0;
  for (const bg of setA) {
    if (setB.has(bg)) hits++;
  }
  const union = setA.size + setB.size - hits;
  return union > 0 && hits / union >= 0.85;
}

export function relevance(query: string, content: string): number {
  const q = bigrams(query);
  if (q.size === 0) return 0;
  const c = bigrams(content);
  if (c.size === 0) return 0;
  let hits = 0;
  for (const bg of q) {
    if (c.has(bg)) hits++;
  }
  return hits / Math.min(q.size, c.size);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function quantizeEmbedding(vec: number[]): number[] {
  return vec.map((v) => Math.round(v * 10000) / 10000);
}

export function parseEvolutionOps(raw: string): MemoryOp[] {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/```[a-z]*\n?/gi, '')
    .replace(/```/g, '');
  const ops: MemoryOp[] = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^(?:[-*•]|\d+[.)、])\s*/, '');
    if (!line || /^NONE$/i.test(line)) continue;
    const parts = line.split(/[|｜]/).map((p) => p.trim());
    const action = parts[0]?.toUpperCase();
    if (action === 'ADD' && parts.length >= 2) {
      const maybeImp = Number(parts[1]);
      let importance = 5;
      let rawContent = '';
      if (parts.length >= 3 && Number.isFinite(maybeImp) && maybeImp >= 1 && maybeImp <= 10) {
        importance = Math.round(maybeImp);
        rawContent = parts.slice(2).join('|').trim();
      } else if (parts.length === 2 || !Number.isFinite(maybeImp)) {
        rawContent = parts.slice(1).join('|').trim();
      } else {
        continue;
      }
      const content = Array.from(rawContent).slice(0, MAX_FACT_CHARS).join('');
      if (content.length >= 2) {
        ops.push({ type: 'add', importance, content });
      }
    } else if (action === 'EXPIRE' && parts.length >= 2) {
      const id = Number(parts[1].replace(/^\[|\]$/g, ''));
      if (Number.isInteger(id) && id > 0) ops.push({ type: 'expire', id });
    } else if (action === 'REINFORCE' && parts.length >= 2) {
      const id = Number(parts[1].replace(/^\[|\]$/g, ''));
      if (Number.isInteger(id) && id > 0) ops.push({ type: 'reinforce', id });
    }
  }
  return ops;
}

export function buildEvolutionPrompt(activeItems: MemoryItem[], pending: Turn[]): string {
  const existing =
    activeItems.length > 0
      ? activeItems.map((m) => `[${m.id}] ${m.content}`).join('\n')
      : '（暂无）';
  const dialogue = pending
    .map((t) => `${t.speaker || '群友'}：${t.user}\n助手：${t.reply}`)
    .join('\n');
  return [
    '根据最新对话更新群记忆。保留饮食偏好、忌口、群梗或近期状态变化，带具体人名；长期忌口和短期状态分成两条写。忽略纯寒暄。',
    '格式（每行一条，不要解释）：',
    'ADD|重要性1到10|简短事实',
    'EXPIRE|被推翻或已结束的旧记忆编号',
    'REINFORCE|再次被提及的旧记忆编号',
    '无更新则只输出 NONE。',
    '',
    '示例：',
    'ADD|8|小明不吃香菜',
    'ADD|5|小明最近上火不吃辣',
    'EXPIRE|2',
    '',
    '当前有效记忆：',
    existing,
    '',
    '最新对话：',
    dialogue,
  ].join('\n');
}

export class GroupMemory {
  private store: Store;
  private now: () => number;
  private batchSize: number;

  constructor(store: Store, opts: { now?: () => number; batchSize?: number } = {}) {
    this.store = store;
    this.now = opts.now ?? (() => Date.now());
    this.batchSize = opts.batchSize ?? 4;
  }

  private key(group: string) {
    return 'memory:' + this.store.hash(group);
  }

  load(group: string): GroupMemoryState {
    return (
      this.store.get<GroupMemoryState>(this.key(group)) ?? {
        nextId: 1,
        items: [],
        recent: [],
        pending: [],
      }
    );
  }

  private save(group: string, state: GroupMemoryState) {
    this.store.set(this.key(group), state, Math.max(this.now(), Date.now()) + STATE_TTL_MS);
  }

  private gc(state: GroupMemoryState, now: number) {
    state.recent = state.recent
      .filter((t) => now - t.at <= SHORT_TERM_TTL_MS)
      .slice(-MAX_RECENT_TURNS);

    state.items = state.items.filter((item) => {
      if (item.validUntil !== undefined) {
        return now - item.validUntil <= EXPIRED_RETENTION_MS;
      }
      return retention(item, now) >= FORGET_THRESHOLD;
    });

    const active = state.items.filter((m) => m.validUntil === undefined);
    if (active.length > MAX_ACTIVE_ITEMS) {
      active.sort((a, b) => retention(b, now) * b.importance - retention(a, now) * a.importance);
      const keepIds = new Set(active.slice(0, MAX_ACTIVE_ITEMS).map((m) => m.id));
      state.items = state.items.filter((m) => m.validUntil !== undefined || keepIds.has(m.id));
    }
  }

  recall(
    group: string,
    query: string,
    opts: { topK?: number; queryEmbedding?: number[] } = {},
  ): { items: MemoryItem[]; recent: Turn[] } {
    const topK = opts.topK ?? 5;
    const queryEmbedding = opts.queryEmbedding;
    const now = this.now();
    const state = this.load(group);
    this.gc(state, now);

    const candidates = state.items
      .filter((m) => m.validUntil === undefined)
      .map((item) => {
        const r = retention(item, now);
        const lexRel = relevance(query, item.content);
        const semRel =
          queryEmbedding && item.embedding ? cosineSimilarity(queryEmbedding, item.embedding) : undefined;
        const matched =
          semRel !== undefined ? semRel >= SEMANTIC_HIT_THRESHOLD || lexRel > 0 : lexRel > 0;
        const rel = semRel !== undefined ? Math.max(Math.max(0, semRel), lexRel) : lexRel;
        const score = 0.4 * r + 0.3 * (item.importance / 10) + 0.3 * rel;
        return { item, matched, score };
      })
      .sort((a, b) => b.score - a.score);

    // 优先召回与当前话题直接相关的记忆；只有真正命中的记忆才刷新 lastAccessedAt（避免无关记忆永生）
    const relevant = candidates.filter((c) => c.matched).slice(0, topK);
    const chosen =
      relevant.length > 0
        ? relevant
        : candidates.filter((c) => c.item.importance >= 8).slice(0, Math.min(2, topK));

    if (relevant.length > 0) {
      const hitIds = new Set(relevant.map((c) => c.item.id));
      for (const item of state.items) {
        if (hitIds.has(item.id)) item.lastAccessedAt = now;
      }
      this.save(group, state);
    }

    return {
      items: chosen.map((c) => c.item),
      recent: state.recent.slice(-4),
    };
  }

  recordTurn(group: string, user: string, reply: string, speaker?: string): boolean {
    const now = this.now();
    const state = this.load(group);
    const turn: Turn = { speaker, user, reply, at: now };
    state.recent.push(turn);
    state.pending.push(turn);
    if (state.pending.length > this.batchSize * 2) {
      state.pending = state.pending.slice(-this.batchSize * 2);
    }
    this.gc(state, now);
    this.save(group, state);
    return state.pending.length >= this.batchSize;
  }

  snapshotForEvolution(group: string): { active: MemoryItem[]; pending: Turn[] } | undefined {
    const now = this.now();
    const state = this.load(group);
    this.gc(state, now);
    if (state.pending.length === 0) return undefined;
    return {
      active: state.items.filter((m) => m.validUntil === undefined).slice(-12),
      pending: [...state.pending],
    };
  }

  applyEvolution(
    group: string,
    ops: MemoryOp[],
    consumedCount: number,
    embeddings?: Map<string, number[]>,
  ) {
    const now = this.now();
    const state = this.load(group);
    const activeById = new Map(
      state.items.filter((m) => m.validUntil === undefined).map((m) => [m.id, m]),
    );

    for (const op of ops) {
      if (op.type === 'expire') {
        const target = activeById.get(op.id);
        if (target) {
          target.validUntil = now;
          activeById.delete(op.id);
        }
      } else if (op.type === 'reinforce') {
        const target = activeById.get(op.id);
        if (target) {
          target.lastAccessedAt = now;
          target.strength = Math.min(MAX_STRENGTH_DAYS, target.strength * REINFORCE_FACTOR);
        }
      } else if (op.type === 'add') {
        const rawVec = embeddings?.get(op.content);
        const vec = rawVec ? quantizeEmbedding(rawVec) : undefined;
        // 仅用对称 Jaccard 相似度 + 极性一致性去重，避免“能吃辣”与“不能吃辣”被误合并
        const dup = Array.from(activeById.values()).find((m) => isDuplicateFact(op.content, m.content));
        if (dup) {
          dup.lastAccessedAt = now;
          dup.strength = Math.min(MAX_STRENGTH_DAYS, dup.strength * REINFORCE_FACTOR);
          dup.importance = Math.max(dup.importance, op.importance);
          if (!dup.embedding && vec) dup.embedding = vec;
        } else {
          const item: MemoryItem = {
            id: state.nextId++,
            content: op.content,
            importance: op.importance,
            strength: Math.max(1, op.importance),
            createdAt: now,
            lastAccessedAt: now,
            validFrom: now,
            ...(vec ? { embedding: vec } : {}),
          };
          state.items.push(item);
          activeById.set(item.id, item);
        }
      }
    }

    state.pending = state.pending.slice(consumedCount);
    this.gc(state, now);
    this.save(group, state);
  }
}
