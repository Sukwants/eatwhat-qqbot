import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.ts';
import { RoomSync } from '../src/sync.ts';

async function setup() {
  const f = fixture();
  await f.bind();
  f.sent.length = 0;
  f.room.roomId = 'AB23:t';
  f.bot.site.snapshot = async () => f.room;
  const groups = f.bot.groups;
  groups.register('g1');
  const sync = new RoomSync(f.bot);
  const event = {
    type: 'room.broadcast' as const,
    roomId: 'AB23:t',
    version: 1,
    code: 'AB23',
    createdAt: Date.now(),
  };
  return { ...f, sync, groups, event };
}

test('广播跳过任何有绑定或关闭广播的群，按顺序发卡和吃什么，重启不重复', async () => {
  const f = await setup();
  for (const [id, code] of [
    ['g2', 'AB23'],
    ['g3', 'CD45'],
  ]) {
    const g = f.groups.register(id);
    g.binding = { code, roomId: code + ':t', version: 1 };
    f.groups.save(g);
  }
  await f.say('/broadcast off', { group: 'g4', role: 'admin' });
  f.groups.register('g5');
  f.sync.receive(f.event);
  const skipped = f.groups.get('g2')!;
  delete skipped.binding;
  f.groups.save(skipped);
  await f.sync.tick();
  await f.say('/broadcast off', { group: 'g5', role: 'owner' });
  await f.sync.outbox.drain();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[0].url, /groups\/g1/);
  assert.match(f.sent[0].body.markdown.content, /AB23/);
  assert.equal(f.sent[1].body.content, '吃什么');
  assert.equal(f.groups.get('g1')?.binding, undefined);
  const restarted = new RoomSync(f.bot);
  restarted.receive(f.event);
  await restarted.tick();
  await restarted.outbox.drain();
  assert.equal(f.sent.length, 2);
  f.room.viewer = { ready: false, joined: false, canManage: false };
  await f.group('吃什么');
  assert.equal(f.siteCalls.at(-1)?.path, '/rooms/AB23/join');
  assert.equal(f.groups.get('g1')?.binding?.roomId, 'AB23:t');
});

test('邀请过期后开新房；无权限不跟发、不建立邀请', async (t) => {
  const f = await setup();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  f.groups.register('g2');
  const push = f.bot.qq.push.bind(f.bot.qq);
  f.bot.qq.push = async (id, reply) => (id === 'g2' ? 'denied' : push(id, reply));
  f.sync.receive(f.event);
  await f.sync.tick();
  await f.sync.outbox.drain();
  assert.equal(f.groups.get('g2')?.invite, undefined);
  t.mock.timers.tick(60001);
  await f.group('吃什么');
  assert.equal(f.siteCalls.at(-1)?.path, '/rooms');
});

test('关闭的房间撤销尚未发送的邀请', async () => {
  const f = await setup();
  f.sync.receive(f.event);
  await f.sync.tick();
  f.sync.receive({ ...f.event, type: 'room.closed' });
  await f.sync.outbox.drain();
  assert.equal(f.sent.length, 0);
});

test('卡片发送过程中房间关闭，取消跟发和邀请', async () => {
  const f = await setup();
  f.sync.receive(f.event);
  await f.sync.tick();
  f.bot.qq.push = async () => {
    f.sync.receive({ ...f.event, type: 'room.closed' });
    return 'sent';
  };
  await f.sync.outbox.drain();
  assert.equal(f.groups.get('g1')?.invite, undefined);
});
