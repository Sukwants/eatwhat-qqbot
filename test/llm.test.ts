import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bot } from '../src/bot.ts';
import { ConfigSchema } from '../src/config.ts';
import { Llm } from '../src/llm.ts';
import { parseMessage, QQ, type Message } from '../src/qq.ts';
import { Site } from '../src/site.ts';
import { Store } from '../src/store.ts';
import { config } from './fixture.ts';

function llmConfig(overrides: Record<string, unknown> = {}) {
  return ConfigSchema.parse({
    ...config,
    LLM_BASE_URL: 'http://127.0.0.1:4000/v1/',
    LLM_API_KEY: 'sk-test-secret',
    LLM_MODEL: 'test-model',
    ...overrides,
  });
}

test('LLM 配置校验：支持同机内网地址，URL 与模型必须成对配置', () => {
  const c = llmConfig();
  assert.equal(c.LLM_BASE_URL, 'http://127.0.0.1:4000/v1');
  assert.equal(c.LLM_MAX_TOKENS, 512);
  assert.equal(c.LLM_MAX_CHARS, 300);
  assert.equal(c.LLM_USER_LIMIT, 5);
  assert.equal(c.LLM_GROUP_LIMIT, 20);
  assert.equal(c.LLM_WINDOW_SEC, 60);
  assert.equal(c.LLM_MAX_CONCURRENCY, 3);

  assert.equal(
    ConfigSchema.safeParse({ ...config, LLM_BASE_URL: '', LLM_MODEL: '' }).success,
    true,
  );
  assert.equal(
    ConfigSchema.safeParse({ ...config, LLM_BASE_URL: 'http://127.0.0.1:4000/v1' }).success,
    false,
  );
  assert.equal(
    ConfigSchema.safeParse({ ...config, LLM_MODEL: 'gpt-4o-mini' }).success,
    false,
  );
  assert.equal(
    ConfigSchema.safeParse({
      ...config,
      LLM_BASE_URL: 'http://127.0.0.1:4000/v1?foo=bar',
      LLM_MODEL: 'gpt-4o-mini',
    }).success,
    false,
  );
  assert.equal(
    ConfigSchema.safeParse({
      ...config,
      LLM_BASE_URL: 'http://api.example.com/v1',
      LLM_MODEL: 'gpt-4o-mini',
    }).success,
    false,
  );
  assert.equal(
    ConfigSchema.safeParse({
      ...config,
      LLM_BASE_URL: 'https://api.example.com/v1',
      LLM_MODEL: 'gpt-4o-mini',
    }).success,
    true,
  );
});

test('启用群聊模型回复时仅放行群内 @ 本机器人的非指令文本，忽略无 @ 与私聊', () => {
  const self = { member_openid: 'me', username: 'bot', is_you: true, scope: 'single' };
  const other = { ...self, member_openid: 'other', is_you: false };
  const atEvent = {
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'm1',
      group_openid: 'g1',
      author: { member_openid: 'u1' },
      content: ' 今天中午吃啥好呀 ',
    },
  };
  assert.equal(parseMessage(atEvent, false), undefined);
  const parsed = parseMessage(atEvent, true);
  assert.equal(parsed?.chat, true);
  assert.equal(parsed?.text, '今天中午吃啥好呀');

  const groupAll = (content: string, mentions = [self]) =>
    parseMessage(
      {
        op: 0,
        t: 'GROUP_MESSAGE_CREATE',
        d: { id: 'm2', group_openid: 'g1', author: { member_openid: 'u1' }, content, mentions },
      },
      true,
    );
  assert.equal(groupAll('<@me> 推荐一家不辣的')?.chat, true);
  assert.equal(groupAll('<@me> 推荐一家不辣的')?.text, '推荐一家不辣的');
  assert.equal(groupAll('<@me> /help')?.chat, undefined);
  assert.equal(groupAll('<@me> 吃什么')?.chat, undefined);
  assert.equal(groupAll('普通群聊消息', []), undefined);
  assert.equal(groupAll('<@other> 你好', [other]), undefined);
  assert.equal(groupAll('<@all> 大家好', [self]), undefined);
  assert.equal(groupAll('<@me>   ', [self]), undefined);
  assert.equal(
    parseMessage(
      {
        op: 0,
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'm3', author: { user_openid: 'u1' }, content: '你好' },
      },
      true,
    ),
    undefined,
  );
  const longText = '吃'.repeat(600);
  const truncatedInput = parseMessage({ ...atEvent, d: { ...atEvent.d, content: longText } }, true);
  assert.equal(Array.from(truncatedInput!.text).length, 500);
});

test('LLM 正常回复、max_tokens 传递、推理标签清理与字符截断，且不要求网站绑定', async () => {
  const requests: { url: string; auth: string | null; body: any }[] = [];
  const c = llmConfig({ LLM_MAX_TOKENS: 128, LLM_MAX_CHARS: 32 });
  const http: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      auth: headers.get('authorization'),
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    return Response.json({
      choices: [
        {
          message: {
            content: '<think>先想一下</think>推荐去校内春禾苑或者同济新天地吃热腾腾的牛肉面🍜，也可以直接发「吃什么」组队抽一家！',
          },
        },
      ],
    });
  };
  const llm = new Llm(c, http);
  const bot = new Bot(new Store(c), new Site(c, http), new QQ(c, http), llm);
  const reply = await bot.handle(
    { id: 'm1', user: 'u-unbound', group: 'g1', text: '中午想吃点热乎的', chat: true },
    'k1',
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:4000/v1/chat/completions');
  assert.equal(requests[0].auth, 'Bearer sk-test-secret');
  assert.equal(requests[0].body.model, 'test-model');
  assert.equal(requests[0].body.max_tokens, 128);
  assert.equal(requests[0].body.stream, false);
  assert.ok(!reply.text.includes('先想一下'));
  assert.equal(Array.from(reply.text).length, 32);
  assert.ok(reply.text.endsWith('…'));
});

test('LLM 用户级与群级滑动窗口限流及窗口过期恢复', async () => {
  let clock = 10_000;
  let calls = 0;
  const c = llmConfig({
    LLM_USER_LIMIT: 2,
    LLM_GROUP_LIMIT: 3,
    LLM_WINDOW_SEC: 60,
  });
  const llm = new Llm(
    c,
    async () => {
      calls++;
      return Response.json({ choices: [{ message: { content: `ok-${calls}` } }] });
    },
    () => clock,
  );
  const msg = (user: string, group = 'g1'): Message => ({
    id: `${user}-${clock}-${calls}`,
    user,
    group,
    text: '你好',
    chat: true,
  });

  assert.equal((await llm.reply(msg('u1'))).text, 'ok-1');
  assert.equal((await llm.reply(msg('u1'))).text, 'ok-2');
  assert.match((await llm.reply(msg('u1'))).text, /聊太快/);
  assert.equal(calls, 2);

  // 同群另一用户消耗第 3 次（达到群上限），第 3 人被群限流
  assert.equal((await llm.reply(msg('u2'))).text, 'ok-3');
  assert.match((await llm.reply(msg('u3'))).text, /本群聊得太热/);
  assert.equal(calls, 3);

  // 不同群不受影响
  assert.equal((await llm.reply(msg('u3', 'g2'))).text, 'ok-4');

  // 滑动窗口过期后恢复
  clock += 61_000;
  assert.equal((await llm.reply(msg('u1'))).text, 'ok-5');
});

test('LLM 并发上限保护与上游异常优雅降级', async () => {
  const gate = Promise.withResolvers<void>();
  const c = llmConfig({ LLM_MAX_CONCURRENCY: 1 });
  let mode: 'hold' | 'error' | 'empty' = 'hold';
  const llm = new Llm(c, async () => {
    if (mode === 'hold') {
      await gate.promise;
      return Response.json({ choices: [{ message: { content: '完成' } }] });
    }
    if (mode === 'error') return new Response('bad gateway', { status: 502 });
    return Response.json({ choices: [{ message: { content: '   ' } }] });
  });

  const m = (id: string): Message => ({ id, user: 'u' + id, group: 'g1', text: 'hi', chat: true });
  const first = llm.reply(m('1'));
  const second = await llm.reply(m('2'));
  assert.match(second.text, /正在回复/);
  gate.resolve();
  assert.equal((await first).text, '完成');

  mode = 'error';
  assert.match((await llm.reply(m('3'))).text, /走神/);

  mode = 'empty';
  assert.match((await llm.reply(m('4'))).text, /吃什么/);
});

test('finish_reason 为 length 时即使以句号结尾也补省略号，未闭合 think 块被清理', async () => {
  const c = llmConfig({ LLM_MAX_CHARS: 50 });
  const llm = new Llm(c, async () =>
    Response.json({
      choices: [{ finish_reason: 'length', message: { content: '第一句说完了。' } }],
    }),
  );
  const reply = await llm.reply({ id: '1', user: 'u1', group: 'g1', text: 'hi', chat: true });
  assert.equal(reply.text, '第一句说完了。…');

  const unclosed = new Llm(c, async () =>
    Response.json({
      choices: [{ finish_reason: 'length', message: { content: '<think>还在思考没说完' } }],
    }),
  );
  const fallback = await unclosed.reply({ id: '2', user: 'u2', group: 'g1', text: 'hi', chat: true });
  assert.ok(!fallback.text.includes('还在思考'));
  assert.match(fallback.text, /吃什么/);
});
