import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bot } from '../src/bot.ts';
import { type PollResult } from '../src/site.ts';
import { fixture, accessToken, expiry } from './fixture.ts';

test('等待中不重复发消息，重启恢复，成功后只私聊通知一次', async () => {
  const f = fixture();
  await f.say('/login');
  const grant = f.grant();
  await f.bot.auth.pollPending();
  assert.match((await f.say('/status')).text, /正在等待/);
  assert.equal(f.sent.length, 0);
  const restarted = new Bot(f.store, f.bot.site, f.bot.qq);
  f.approve(grant);
  await restarted.auth.pollPending();
  await restarted.auth.pollPending();
  assert.deepEqual(f.store.get('token:u1'), grant);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].url, /users\/u1\/messages$/);
  assert.match(f.sent[0].body.content, /已绑定/);
  assert.ok(!JSON.stringify(f.sent).includes(grant.state));
  assert.ok(!JSON.stringify(f.sent).includes(accessToken));
  assert.equal(f.siteCalls.filter((c) => c.method === 'GET').length, 2);
  assert.match((await f.group('/room')).text, /AB23/);
});

for (const [status, message] of [
  ['expired', /过期/],
  ['rejected', /拒绝/],
  ['consumed', /已被领取/],
  ['AUTH_NOT_FOUND', /找不到/],
] as const) {
  test(status + ' 停止轮询并说明重新登录方式', async () => {
    const f = fixture();
    await f.say('/login');
    const { state } = f.grant();
    if (status === 'AUTH_NOT_FOUND') f.approvals.delete(state);
    else f.approvals.set(state, { status });
    await f.bot.auth.pollPending();
    await f.bot.auth.pollPending();
    assert.equal(f.siteCalls.length, 2);
    assert.equal(f.store.get('token:u1'), undefined);
    assert.equal(f.store.get('pending:' + state), undefined);
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].body.content, message);
    assert.match((await f.say('/status')).text, /\/login/);
  });
}

test('并发扫描不会重复领取，登录取消时撤销刚签发的旧令牌', async () => {
  const f = fixture();
  await f.say('/login');
  const claim = Promise.withResolvers<PollResult>();
  let n = 0;
  f.bot.site.pollAuthorization = async () => {
    n++;
    return claim.promise;
  };
  const first = f.bot.auth.pollPending();
  await f.bot.auth.pollPending();
  assert.equal(n, 1);
  await f.say('/logout');
  await f.say('/login');
  const current = f.grant().state;
  claim.resolve({ status: 'approved', accessToken, expiresAt: expiry() });
  await first;
  assert.equal(f.store.get('token:u1'), undefined);
  assert.equal(f.store.get('login:u1'), current);
  assert.equal(f.siteCalls.at(-1)?.path, '/revoke');
  assert.equal(f.sent.length, 0);
});

test('临时断网、限流和服务端错误后可继续领取，通知失败不影响已保存的绑定', async () => {
  const f = fixture();
  await f.say('/login');
  const http = f.bot.site.http;
  let calls = 0;
  f.bot.site.http = async (...args) => {
    calls++;
    if (calls === 1) throw new Error('network');
    if (calls === 2) return Response.json({ error: { code: 'RATE_LIMITED' } }, { status: 429 });
    if (calls === 3) return Response.json({ error: { code: 'INTERNAL_ERROR' } }, { status: 500 });
    return http(...args);
  };
  f.bot.qq.send = async () => {
    throw new Error('offline');
  };
  f.approve();
  for (let i = 0; i < 5; i++) await f.bot.auth.pollPending();
  assert.equal(calls, 4);
  assert.match((await f.say('/status')).text, /已绑定/);
});

test('临近过期批准仍能在宽限期领取，超过上限停止请求', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture();
  await f.say('/login');
  t.mock.timers.tick(301000);
  f.approve();
  await f.bot.auth.pollPending();
  assert.match((await f.say('/status')).text, /已绑定/);
  await f.say('/logout');
  await f.say('/login');
  const count = f.siteCalls.length;
  t.mock.timers.tick(361000);
  await f.bot.auth.pollPending();
  assert.equal(f.siteCalls.length, count);
  assert.match((await f.say('/status')).text, /过期/);
});

test('网站返回的过期令牌不能绑定', async () => {
  const f = fixture();
  await f.say('/login');
  f.approve({ ...f.grant(), expiresAt: '2000-01-01T00:00:00.000Z' });
  await f.bot.auth.pollPending();
  assert.equal(f.store.get('token:u1'), undefined);
  assert.match((await f.say('/status')).text, /过期/);
});
