import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Server } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { startBot } from '../src/runtime.ts';
import { QQ } from '../src/qq.ts';
import { config, fixture, accessToken } from './fixture.ts';

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail('等待网关事件超时');
}

async function setup(t: TestContext) {
  const f = fixture();
  const sockets: WebSocket[] = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss.on('connection', (socket) => {
    socket.on('error', () => {});
    sockets.push(socket);
  });
  await once(wss, 'listening');
  const addr = wss.address();
  assert.ok(addr && typeof addr === 'object');
  const fetchMock = f.bot.qq.http;
  const lookups: string[] = [];
  f.bot.qq.http = async (url, init) => {
    if (String(url) !== 'https://api.bot.qq.com/gateway') return fetchMock(url, init);
    lookups.push(init?.method + ' ' + new Headers(init?.headers).get('authorization'));
    return Response.json({ url: 'wss://api.bot.qq.com/websocket/' });
  };
  // Only the mock QQ gateway listens. The bot must make outbound connections only.
  const listen = t.mock.method(Server.prototype, 'listen', () => {
    throw new Error('机器人不应监听本地端口');
  });
  const stop = startBot(f.bot, {
    open(url) {
      assert.equal(url, 'wss://api.bot.qq.com/websocket/');
      return new WebSocket('ws://127.0.0.1:' + addr.port);
    },
    retryDelay: () => 10,
  });
  t.after(async () => {
    stop();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    f.store.db.close();
    assert.equal(listen.mock.callCount(), 0);
  });
  const hello = async (index: number, ms = 45000) => {
    await waitFor(() => !!sockets[index]);
    const socket = sockets[index];
    const response = nextPacket(socket);
    send(socket, { op: 10, d: { heartbeat_interval: ms } });
    return { socket, auth: await response };
  };
  return { ...f, hello, sockets, lookups };
}

function send(socket: WebSocket, data: unknown) {
  socket.send(JSON.stringify(data));
}
async function nextPacket(socket: WebSocket) {
  const [raw] = await once(socket, 'message', { signal: AbortSignal.timeout(3000) });
  return JSON.parse(raw.toString());
}
const ready = { op: 0, s: 1, t: 'READY', d: { session_id: 'session-a' } };
const identify = {
  op: 2,
  d: { token: 'QQBot qq-test', intents: 1 << 25, shard: [0, 1], properties: {} },
};
const create = {
  op: 0,
  s: 3,
  t: 'GROUP_AT_MESSAGE_CREATE',
  d: {
    id: 'msg2',
    content: ' /room',
    author: { member_openid: 'm1', union_openid: 'x' },
    group_openid: 'g1',
  },
};

test('WebSocket 登录、私聊授权、定时轮询、群聊建房和心跳序号', async (t) => {
  const f = await setup(t);
  const { socket, auth } = await f.hello(0);
  assert.deepEqual(f.lookups, ['GET QQBot qq-test']);
  assert.deepEqual(auth, identify);
  send(socket, ready);
  send(socket, {
    op: 0,
    s: 2,
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'msg1', content: ' /login ', author: { user_openid: 'u1', union_openid: 'x' } },
  });
  await waitFor(() => f.sent.length === 1);
  assert.match(f.sent[0].url, /users\/u1\/messages$/);
  assert.match(f.sent[0].body.markdown.content, /bot\/authorize/);
  f.approve();
  await waitFor(() => f.sent.length === 2);
  assert.equal(f.sent[1].body.msg_seq, 2);
  assert.equal(f.sent[1].body.msg_id, 'msg1');
  assert.match(f.sent[1].body.content, /已绑定/);
  send(socket, create);
  send(socket, { ...create, s: 4 });
  const beat = nextPacket(socket);
  send(socket, { op: 1 });
  assert.deepEqual(await beat, { op: 1, d: 4 });
  send(socket, { op: 11 });
  await waitFor(() => f.sent.length === 3);
  assert.equal(f.siteCalls.filter((c) => c.path === '/rooms').length, 1);
  assert.match(f.sent[2].url, /groups\/g1\/messages$/);
  assert.equal(f.sent[2].body.msg_id, 'msg2');
  assert.equal(f.sent[2].body.msg_seq, 1);
  assert.doesNotMatch(JSON.stringify(f.sent), new RegExp(accessToken));
});

test('全量群消息中的 @机器人 /help 能通过网关收到回复', async (t) => {
  const f = await setup(t);
  const { socket } = await f.hello(0);
  send(socket, ready);
  send(socket, {
    ...create,
    t: 'GROUP_MESSAGE_CREATE',
    d: { ...create.d, content: '<@bot1> /help', mentions: [{ member_openid: 'bot1', is_you: true }] },
  });
  await waitFor(() => f.sent.length === 1);
  assert.match(f.sent[0].body.markdown.content, /\/login/);
  assert.equal(f.sent[0].body.msg_id, 'msg2');
});

test('无 @ 群消息仅响应吃什么，与 @ 事件按消息 ID 去重', async (t) => {
  const f = await setup(t);
  await f.bind('x');
  f.sent.length = 0;
  const { socket } = await f.hello(0);
  send(socket, ready);
  const meal = { ...create, t: 'GROUP_MESSAGE_CREATE', d: { ...create.d, content: '吃什么' } };
  send(socket, { ...meal, s: 2, d: { ...meal.d, id: 'chat', content: '大家吃什么' } });
  send(socket, meal);
  send(socket, { ...meal, s: 4, t: 'GROUP_AT_MESSAGE_CREATE' });
  await waitFor(() => f.sent.length === 1);
  assert.equal(f.sent[0].body.content, '吃什么');
  f.room.viewer = { canManage: false, joined: false, ready: false };
  send(socket, {
    ...meal,
    s: 5,
    d: { ...meal.d, id: 'msg3', author: { member_openid: 'm2', union_openid: 'x' } },
  });
  await waitFor(() => f.sent.length === 2);
  assert.deepEqual(f.sent.map((m) => m.body.msg_id).sort(), ['msg2', 'msg3']);
  assert.match(f.sent[1].body.markdown.content, /小周/);
  assert.deepEqual(
    f.siteCalls.slice(-3).map((c) => c.path),
    ['/rooms', '/rooms/AB23', '/rooms/AB23/join'],
  );
  await delay(5100);
  assert.equal(f.sent.length, 2);
});

test('发起人跟发不提前展示，五秒后按原消息序号 2 发送房间', async (t) => {
  const f = await setup(t);
  await f.bind('x');
  f.sent.length = 0;
  const { socket } = await f.hello(0);
  send(socket, ready);
  const meal = { ...create, t: 'GROUP_MESSAGE_CREATE', d: { ...create.d, content: '吃什么' } };
  send(socket, meal);
  send(socket, { ...meal, s: 4, d: { ...meal.d, id: 'repeat' } });
  await waitFor(() => f.sent.length === 1);
  assert.equal(f.sent[0].body.content, '吃什么');
  await delay(4500);
  assert.equal(f.sent.length, 1);
  await waitFor(() => f.sent.length === 2);
  assert.equal(f.sent[1].body.msg_seq, 2);
  assert.equal(f.sent[1].body.msg_id, 'msg2');
  assert.match(f.sent[1].body.markdown.content, /AB23/);
});

test('断线恢复使用最新序号，RESUMED 前接收补发事件并去重', async (t) => {
  const f = await setup(t);
  await f.bind('x');
  f.sent.length = 0;
  const { socket } = await f.hello(0);
  send(socket, ready);
  send(socket, { op: 0, s: 2, t: 'IGNORED', d: {} });
  send(socket, { op: 7 });
  const next = await f.hello(1);
  assert.deepEqual(next.auth, { op: 6, d: { token: 'QQBot qq-test', session_id: 'session-a', seq: 2 } });
  send(next.socket, create);
  await waitFor(() => f.sent.length === 1);
  send(next.socket, { ...create, s: 4 });
  send(next.socket, { op: 0, s: 5, t: 'RESUMED', d: '' });
  next.socket.close(4009);
  const again = await f.hello(2);
  assert.equal(again.auth.d.seq, 5);
  assert.equal(f.siteCalls.filter((c) => c.path === '/rooms').length, 1);
  send(again.socket, { op: 9, d: false });
  assert.deepEqual((await f.hello(3)).auth, identify);
});

test('按 Hello 周期发送心跳，漏收 ACK 后重连，序号失效重新鉴权', async (t) => {
  const f = await setup(t);
  const { socket } = await f.hello(0, 100);
  send(socket, ready);
  assert.deepEqual(await nextPacket(socket), { op: 1, d: 1 });
  send(socket, { op: 11 });
  assert.deepEqual(await nextPacket(socket), { op: 1, d: 1 });
  const next = await f.hello(1);
  assert.equal(next.auth.op, 6);
  next.socket.close(4007);
  const last = await f.hello(2);
  assert.deepEqual(last.auth, identify);
  last.socket.close(4014);
  await once(last.socket, 'close');
  await delay(100);
  assert.equal(f.sockets.length, 3);
});

test('网关拒绝过期令牌后重新获取，禁止向明文地址发凭证', async () => {
  let n = 0;
  const qq = new QQ(config, async (url) => {
    if (String(url).endsWith('getAppAccessToken'))
      return Response.json({ access_token: 'token-' + ++n, expires_in: '7200' });
    if (n === 1) return new Response(null, { status: 401 });
    return Response.json({ url: 'ws://bad.example/gateway' });
  });
  await assert.rejects(qq.gateway(), /QQ gateway/);
  await assert.rejects(qq.gateway(), /Invalid QQ gateway URL/);
  assert.equal(n, 2);
});
