import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigSchema } from '../src/config.ts';
import { Llm } from '../src/llm.ts';
import { GroupMemory, parseEvolutionOps, retention } from '../src/memory.ts';
import { Store } from '../src/store.ts';
import { config } from './fixture.ts';

const DAY_MS = 86_400_000;

test('演化指令解析：支持 ADD/EXPIRE/REINFORCE，剥离思考标签并忽略非法行', () => {
  const ops = parseEvolutionOps(`
    <think>先分析一下</think>
    - ADD|8|yxr 不吃香菜
    EXPIRE|2
    REINFORCE|5
    ADD|99|无效重要性
    EXPIRE|abc
    NONE
  `);
  assert.deepEqual(ops, [
    { type: 'add', importance: 8, content: 'yxr 不吃香菜' },
    { type: 'expire', id: 2 },
    { type: 'reinforce', id: 5 },
  ]);
});

test('遗忘曲线衰减、间隔强化与时序失效', () => {
  let now = 1_000_000;
  const store = new Store(config);
  const mem = new GroupMemory(store, { now: () => now, batchSize: 2 });

  mem.applyEvolution(
    'g1',
    [
      { type: 'add', importance: 2, content: '今天下雨不想出门' },
      { type: 'add', importance: 8, content: 'yxr 不吃香菜' },
      { type: 'add', importance: 7, content: 'sgc 最近上火戒辣' },
    ],
    0,
  );

  // 初始 3 条都在；仅相关性 > 0 的记忆会被召回并刷新
  assert.equal(mem.load('g1').items.length, 3);
  assert.deepEqual(
    mem.recall('g1', 'yxr不吃香菜吗').items.map((m) => m.content),
    ['yxr 不吃香菜'],
  );

  // 过 2 天，强化“yxr 不吃香菜”，并让“sgc 最近上火戒辣”时序失效
  now += 2 * DAY_MS;
  mem.applyEvolution(
    'g1',
    [
      { type: 'reinforce', id: 2 },
      { type: 'expire', id: 3 },
    ],
    0,
  );
  const afterExpire = mem.recall('g1', '辣椒').items.map((m) => m.content);
  assert.ok(!afterExpire.includes('sgc 最近上火戒辣'));

  // 再过 5 天（共 7 天）：importance=2, strength=2 的旧吐槽自然衰减淘汰（R < 0.15），
  // 被强化过的 strength=12 的“yxr 不吃香菜”依然保留
  now += 5 * DAY_MS;
  const remaining = mem.recall('g1', '吃什么').items;
  assert.deepEqual(
    remaining.map((m) => m.content),
    ['yxr 不吃香菜'],
  );
  assert.ok(retention(remaining[0], now) > 0.5);
});

test('Llm 集成 GroupMemory：多轮短期记忆 + 演化写入 + 后续召回注入', async () => {
  const now = 1_000_000;
  const c = ConfigSchema.parse({
    ...config,
    LLM_BASE_URL: 'http://127.0.0.1:4000/v1',
    LLM_MODEL: 'test-model',
    LLM_MEMORY: 'true',
    LLM_MEMORY_BATCH: 2,
  });
  const store = new Store(c);
  const mem = new GroupMemory(store, { now: () => now, batchSize: 2 });
  const seenPayloads: any[] = [];
  let call = 0;

  const llm = new Llm(
    c,
    async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      seenPayloads.push(body);
      call++;
      // 第 1、2 次是前台对话，第 3 次是演化整理，第 4 次是演化后的新对话
      if (body.messages[0].content.includes('记忆整理器')) {
        return Response.json({
          choices: [{ message: { content: 'ADD|8|群友 yxr 不吃香菜' } }],
        });
      }
      return Response.json({
        choices: [{ message: { content: `收到第${call}句` } }],
      });
    },
    () => now,
    mem,
  );

  await llm.reply({ id: '1', user: 'u1', group: 'g1', text: '我叫 yxr，我不吃香菜', chat: true });
  await llm.reply({ id: '2', user: 'u1', group: 'g1', text: '中午推荐点清淡的', chat: true });
  // 等待异步演化完成
  await new Promise((r) => setTimeout(r, 30));

  // 第 2 轮应该带上了第 1 轮短期对话上下文
  assert.equal(seenPayloads[1].messages.length, 4); // system + prev user + prev assistant + cur user

  // 第 3 次对话（演化后）system prompt 应包含演化出的群记忆
  await llm.reply({ id: '3', user: 'u2', group: 'g1', text: '给 yxr 点菜要注意啥', chat: true });
  const lastSystem = seenPayloads.at(-1).messages[0].content as string;
  assert.match(lastSystem, /yxr 不吃香菜/);
});

test('Embedding 语义召回、语义去重与失败自动降级到 2-gram', async () => {
  const now = Date.now();
  const c = ConfigSchema.parse({
    ...config,
    LLM_BASE_URL: 'http://127.0.0.1:4000/v1',
    LLM_MODEL: 'test-model',
    LLM_EMBEDDING_MODEL: 'bge-small-zh-v1.5',
    LLM_MEMORY: 'true',
    LLM_MEMORY_BATCH: 1,
  });
  const store = new Store(c);
  const mem = new GroupMemory(store, { now: () => now, batchSize: 1 });
  let embedFails = false;
  let lastSystem = '';

  const vecFor = (text: string) => {
    if (text.includes('辣') || text.includes('川菜')) return [0.95, 0.3, 0];
    if (text.includes('下雨')) return [0, 0, 1];
    return [0, 1, 0];
  };

  const llm = new Llm(
    c,
    async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/embeddings')) {
        if (embedFails) return new Response('unavailable', { status: 503 });
        return Response.json({
          data: (body.input as string[]).map((t) => ({ embedding: vecFor(t) })),
        });
      }
      if (body.messages[0].content.includes('记忆整理器')) {
        return Response.json({
          choices: [
            {
              message: {
                content: 'ADD|6|yxr最近上火不能吃辣\nADD|3|sgc下雨不想出门',
              },
            },
          ],
        });
      }
      lastSystem = body.messages[0].content;
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    },
    () => now,
    mem,
  );

  await llm.reply({ id: '1', user: 'yxr', group: 'g1', text: '我上火不能吃辣', chat: true });
  await new Promise((r) => setTimeout(r, 30));

  // 字面完全不含“辣”和“yxr”，但语义向量命中“川菜 ↔ 不能吃辣”，且过滤掉“下雨”
  await llm.reply({ id: '2', user: 'fwj', group: 'g1', text: '今晚吃川菜行吗', chat: true });
  assert.match(lastSystem, /yxr最近上火不能吃辣/);
  assert.ok(!lastSystem.includes('sgc下雨不想出门'));

  // 反义短句（如“能吃辣” vs “不能吃辣”）不应被去重误吞并
  const beforeCount = mem.load('g1').items.length;
  mem.applyEvolution(
    'g1',
    [{ type: 'add', importance: 7, content: '能吃辣' }],
    0,
    new Map([['能吃辣', [0.95, 0.3, 0]]]),
  );
  assert.equal(mem.load('g1').items.length, beforeCount + 1);

  // Embeddings 接口故障时自动降级到 2-gram，依然能召回字面匹配记忆
  embedFails = true;
  await llm.reply({ id: '3', user: 'fwj', group: 'g1', text: 'yxr今天能吃辣吗', chat: true });
  assert.match(lastSystem, /yxr最近上火不能吃辣/);
});

test('并发配额覆盖 embed() 等待期与后台 evolve() 演化', async () => {
  const now = Date.now();
  const c = ConfigSchema.parse({
    ...config,
    LLM_BASE_URL: 'http://127.0.0.1:4000/v1',
    LLM_MODEL: 'test-model',
    LLM_EMBEDDING_MODEL: 'bge-small-zh-v1.5',
    LLM_MEMORY: 'true',
    LLM_MEMORY_BATCH: 10,
    LLM_MAX_CONCURRENCY: 1,
  });
  const store = new Store(c);
  const mem = new GroupMemory(store, { now: () => now, batchSize: 10 });
  const embedGate = Promise.withResolvers<void>();
  const evolveGate = Promise.withResolvers<void>();
  let phase: 'embed' | 'evolve' = 'embed';

  const llm = new Llm(
    c,
    async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith('/embeddings')) {
        if (phase === 'embed') await embedGate.promise;
        return Response.json({ data: (body.input as string[]).map(() => ({ embedding: [1, 0] })) });
      }
      if (body.messages[0].content.includes('记忆整理器')) {
        if (phase === 'evolve') await evolveGate.promise;
        return Response.json({ choices: [{ message: { content: 'NONE' } }] });
      }
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    },
    () => now,
    mem,
  );

  // 1) embed() 等待期间已占坑，第二个请求应被并发上限拒绝
  const first = llm.reply({ id: '1', user: 'u1', group: 'g1', text: '你好', chat: true });
  const second = await llm.reply({ id: '2', user: 'u2', group: 'g1', text: '嗨', chat: true });
  assert.match(second.text, /正在回复/);
  embedGate.resolve();
  assert.equal((await first).text, 'ok');

  // 2) evolve() 进行期间也占用同一个并发配额
  phase = 'evolve';
  const evo = llm.evolve('g1');
  const third = await llm.reply({ id: '3', user: 'u3', group: 'g1', text: '在吗', chat: true });
  assert.match(third.text, /正在回复/);
  evolveGate.resolve();
  await evo;
});
