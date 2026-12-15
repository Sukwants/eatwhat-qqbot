import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.ts';
import { RoomSync } from '../src/sync.ts';

async function setup() {
  const f = fixture();
  await f.bind();
  f.sent.length = 0;
  f.store.set('token:u1', { ...f.grant(), userId: 'host' }, Date.now() + 60000);
  f.room.roomId = 'AB23:t';
  f.room.members[0].userId = 'host';
  f.bot.site.snapshot = async () => f.room;
  await f.group('/room');
  const sync = new RoomSync(f.bot);
  function update(
    type: 'room.updated' | 'room.closed' | 'room.group_drawn' | 'room.restaurant_drawn' = 'room.updated',
  ) {
    sync.receive({
      type,
      roomId: 'AB23:t',
      code: 'AB23',
      version: f.room.version,
      createdAt: Date.now(),
    });
  }
  return { ...f, sync, update };
}

test('普通变更等待最后一次更新后五秒，只展示最新版本', async (t) => {
  const f = await setup();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  f.room.version++;
  f.update();
  t.mock.timers.tick(4500);
  f.room.version++;
  f.update();
  t.mock.timers.tick(4999);
  await f.sync.tick();
  await f.sync.outbox.drain();
  assert.equal(f.sent.length, 0);
  t.mock.timers.tick(1);
  await f.sync.tick();
  await f.sync.outbox.drain();
  assert.equal(f.sent.length, 1);
  assert.equal(f.bot.groups.get('g1')?.binding?.version, 3);
});

test('抽区取消防抖，操作群不重复发，其他群立即同步；群内最后一人离开只解绑对应群', async () => {
  const f = await setup();
  const other = f.bot.groups.register('g2');
  other.binding = { roomId: 'AB23:t', code: 'AB23', version: 1 };
  other.users = [{ user: 'u2', state: 'other' }];
  f.bot.groups.save(other);
  f.store.set('token:u2', { ...f.grant(), userId: 'guest', state: 'other' }, Date.now() + 60000);
  f.room.members.push({
    ...f.room.members[0],
    userId: 'guest',
    username: '外群',
    isHost: false,
    ready: true,
  });
  f.room.version++;
  f.update();
  await f.group('/ready AB23');
  f.update('room.group_drawn');
  await f.sync.tick();
  await f.sync.outbox.drain();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].url, /groups\/g2/);
  f.room.members.pop();
  f.room.version++;
  f.update('room.restaurant_drawn');
  await f.sync.tick();
  assert.ok(f.bot.groups.get('g1')?.binding);
  assert.equal(f.bot.groups.get('g2')?.binding, undefined);
  f.update('room.closed');
  assert.equal(f.bot.groups.get('g1')?.binding, undefined);
});

test('相同房号不同生命周期的关闭不影响当前绑定', async () => {
  const f = await setup();
  f.sync.receive({
    type: 'room.closed',
    roomId: 'AB23:old',
    code: 'AB23',
    version: 100,
    createdAt: Date.now(),
  });
  assert.ok(f.bot.groups.get('g1')?.binding);
});

test('抽区发生在复读后的等待期间，只更新待发的第一张卡片', async () => {
  const f = await setup();
  const expiry = Date.now() + 30000;
  const reply = await f.group('/room');
  f.store.set('announcement:' + f.store.hash('g1'), 'first', expiry);
  f.store.set('job:first', { reply, expiry }, expiry);
  f.room.version++;
  f.room.drawState.lockedGroupId = 'g-campus';
  f.update('room.group_drawn');
  await f.sync.tick();
  assert.equal(f.store.entries('push:').length, 0);
  assert.match(f.store.get<{ reply: { text: string } }>('job:first')!.reply.text, /抽中大区/);
});
