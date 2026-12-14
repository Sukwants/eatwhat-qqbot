import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage } from '../src/qq.ts';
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

test('群主和管理员不需授权即可开关广播，群间隔离，QQ 拒收独立生效', async () => {
  const f = fixture();
  assert.match((await f.group('/broadcast off')).text, /仅群主/);
  const m = parseMessage({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      group_openid: 'g1',
      id: 'm',
      content: '/broadcast off',
      author: { member_openid: 'a', member_role: 'admin' },
    },
  })!;
  assert.match((await f.bot.handle(m, 'key')).text, /已关闭/);
  assert.match((await f.group('/broadcast')).text, /已关闭/);
  assert.match((await f.say('/broadcast', { group: 'g2' })).text, /已开启/);
  f.bot.groups.event('g1', 'GROUP_MSG_REJECT');
  assert.match((await f.say('/broadcast on', { group: 'g1', role: 'owner' })).text, /禁止/);
  f.bot.groups.event('g1', 'GROUP_DEL_ROBOT');
  assert.equal(f.bot.groups.get('g1'), undefined);
});
