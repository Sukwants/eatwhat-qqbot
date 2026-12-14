import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.ts';
import { Outbox } from '../src/outbox.ts';

test('主动发送省略被动回复字段，无权限不影响其他群，已退群清理记录', async () => {
  const f = fixture();
  const q = new Outbox(f.bot.groups, f.bot.qq);
  for (const group of ['g1', 'g2', 'g3']) {
    const g = f.bot.groups.register(group);
    g.binding = { roomId: 'r', code: 'AB23', version: 1 };
    f.bot.groups.save(g);
    q.enqueue(group, 'r', 2, { text: 'hi' });
  }
  const http = f.bot.qq.http;
  f.bot.qq.http = async (url, init) => {
    if (String(url).includes('/g1/')) return Response.json({ code: 40034105 }, { status: 403 });
    if (String(url).includes('/g2/')) return Response.json({ code: 40034101 }, { status: 400 });
    return http(url, init);
  };
  await q.drain();
  await q.drain();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].body, { msg_type: 0, content: 'hi' });
  assert.equal(f.bot.groups.get('g2'), undefined);
  assert.equal(f.bot.groups.get('g3')?.binding?.version, 2);
  assert.equal(f.store.entries('push:').length, 0);
});

test('按分钟限制主动消息，重建队列后仍遵守限额', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture();
  const groups = f.bot.groups;
  const g = groups.register('g1');
  g.binding = { code: 'AB23', roomId: 'r', version: 1 };
  groups.save(g);
  const q = new Outbox(groups, f.bot.qq);
  for (let version = 2; version <= 22; version++) {
    q.enqueue(g.id, 'r', version, { text: 'v' + version });
    await q.drain();
  }
  assert.equal(f.sent.length, 20);
  const next = new Outbox(groups, f.bot.qq);
  await next.drain();
  assert.equal(f.sent.length, 20);
  t.mock.timers.tick(60001);
  await next.drain();
  assert.equal(f.sent.length, 21);
});
