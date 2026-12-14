import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.ts';

test('旧令牌补充身份，关联仅适用于当前群和当前授权', async () => {
  const f = fixture();
  await f.bind();
  const g = f.bot.groups;
  const alias = { user: 'u1', state: f.grant().state };
  f.store.set('group:g1:m', alias, Date.now() + 60000);
  f.store.set('token:u1', { ...f.grant(), userId: undefined }, Date.now() + 60000);
  f.bot.site.me = async () => 'u-host';
  await g.migrate(f.bot.site);
  f.room.members[0].userId = 'u-host';
  assert.equal(g.present(g.get('g1')!, f.room), true);
  assert.equal(g.present(g.register('g2'), f.room), false);
  await f.say('/logout');
  assert.equal(g.present(g.get('g1')!, f.room), false);
});
