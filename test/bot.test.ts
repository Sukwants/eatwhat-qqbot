import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, QQ, render } from '../src/qq.ts';
import { card } from '../src/rooms.ts';
import { Site } from '../src/site.ts';
import { config, fixture, sampleRoom, accessToken, expiry } from './fixture.ts';

test('吃什么支持无 @ 群消息，忽略普通聊天、无 @ 命令、机器人和私聊', () => {
  const event = {
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'm',
      group_openid: 'g',
      author: { member_openid: 'a', user_openid: 'b' },
      content: ' 吃什么 ',
    },
  };
  assert.equal(parseMessage(event)?.text, '吃什么');
  assert.equal(parseMessage({ ...event, t: 'C2C_MESSAGE_CREATE' }), undefined);
  event.t = 'GROUP_MESSAGE_CREATE';
  assert.equal(parseMessage(event)?.group, 'g');
  assert.equal(parseMessage(event)?.user, 'a');
  assert.ok(!parseMessage({ ...event, d: { ...event.d, author: { member_openid: 'a', bot: true } } }));
  event.d.content = '/room';
  assert.equal(parseMessage(event), undefined);
  event.d.content = '今天吃什么';
  assert.equal(parseMessage(event), undefined);
});

test('全量群消息只解析发给当前机器人的命令，并保留参数', () => {
  const self = { member_openid: 'me', username: 'bot', is_you: true, scope: 'single' };
  const other = { ...self, member_openid: 'other', is_you: false };
  const parse = (content: string, mentions = [self]) =>
    parseMessage({
      op: 0,
      t: 'GROUP_MESSAGE_CREATE',
      d: { id: 'm', group_openid: 'g', author: { member_openid: 'a' }, content, mentions },
    })?.text;
  assert.equal(parse(' <@me>　/area AB23 +3 v1 '), '/area AB23 +3 v1');
  assert.equal(parse('<@me>/link'), '/link');
  assert.equal(parse('@bot /help'), '/help');
  assert.equal(parse(' /help '), '/help');
  assert.equal(parse('<@me> 吃什么'), '吃什么');
  assert.equal(parse('<@other> /room', [other]), undefined);
  assert.equal(parse('<@other> /room', [other, self]), undefined);
  assert.equal(parse('<@all> /room'), undefined);
  assert.equal(parse('@bot /room', []), undefined);
  assert.equal(parse('<@me> /room', []), undefined);
});

test('吃什么按群串行建房，重复查看，其他成员加入并就绪', async () => {
  const f = fixture();
  assert.match((await f.group('吃什么')).text, /授权/);
  assert.equal(f.siteCalls.length, 0);
  await f.bind();
  await Promise.all([f.group('吃什么'), f.group('吃什么')]);
  assert.deepEqual(
    f.siteCalls.slice(-2).map((c) => c.path),
    ['/rooms', '/rooms/AB23'],
  );
  assert.equal(f.room.viewer.ready, false);
  f.room.viewer = { canManage: false, joined: false, ready: false };
  await f.group('吃什么');
  assert.equal(f.siteCalls.at(-1)?.path, '/rooms/AB23/join');
  assert.deepEqual(f.siteCalls.at(-1)?.body, { ready: true, version: 1 });
  await f.say('吃什么', { group: 'g2' });
  assert.equal(f.siteCalls.at(-1)?.path, '/rooms');
});

test('群内分享不切换，显式新建绑定，关闭后再开房', async () => {
  const f = fixture();
  await f.bind();
  await f.group('/room AB23');
  await f.group('吃什么');
  assert.equal(f.siteCalls.at(-1)?.path, '/rooms');
  await f.group('/room');
  assert.equal(f.siteCalls.at(-1)?.path, '/rooms');
  await f.group('吃什么');
  assert.equal(f.siteCalls.at(-1)?.path, '/rooms/AB23');
  f.room.status = 'closed';
  await f.group('吃什么');
  assert.equal(f.siteCalls.at(-1)?.path, '/rooms');
});

test('群聊不生成登录链接，授权只能消费一次，解绑后重放无效', async () => {
  const f = fixture();
  assert.match((await f.group('/login')).text, /仅限私聊/);
  assert.equal(f.siteCalls.length, 0);
  await f.say('/login');
  const old = f.grant();
  await f.say('/login');
  const grant = f.grant();
  f.approve(old);
  f.approve(grant);
  await f.bot.auth.pollPending();
  assert.equal(f.siteCalls.at(-1)?.path, '/authorizations/' + grant.state);
  assert.equal(f.siteCalls.length, 3);
  assert.equal(f.store.get<{ state: string }>('token:u1')?.state, grant.state);
  const rows = f.store.db.prepare('SELECT data FROM kv').all();
  for (const row of rows) assert.ok(!Buffer.from(row.data as Uint8Array).includes(accessToken));
  assert.match((await f.say('/logout')).text, /解除/);
  await f.bot.auth.pollPending();
  assert.equal(f.siteCalls.at(-1)?.path, '/revoke');
  assert.match((await f.say('/status')).text, /未绑定/);
});

test('绑定后主动提示关联，群里可直接领码，私聊完成关联', async () => {
  const f = fixture();
  await f.bind();
  assert.match(f.sent.at(-1)?.body.content, /@机器人 \/link/);
  for (const cmd of ['/status', '/login', '/link', '/help']) {
    assert.match((await f.say(cmd)).text, /\/link 关联码/);
  }
  const who = { user: 'm', union: undefined, group: 'g1' };
  const prompt = await f.say('/link', who);
  const cmd = prompt.text.match(/\/link [A-F0-9]{10}/)![0];
  assert.match((await f.say(cmd)).text, /关联成功/);
  assert.ok(!f.siteCalls.some((c) => c.path.startsWith('/rooms')));
  assert.match((await f.say('/room', who)).text, /AB23/);
});

test('缺少 union_openid 时必须通过 QQ 群消息原作者验证，群间隔离', async () => {
  const f = fixture();
  await f.bind();
  const who = { user: 'm', union: undefined, group: 'g1' };
  const prompt = await f.say('/room', who);
  const cmd = prompt.text.match(/\/link [A-F0-9]{10}/)![0];
  f.store.set('token:other', f.grant(), Date.now() + 60000);
  assert.match((await f.say(cmd, { user: 'other' })).text, /未能验证/);
  assert.match((await f.say(cmd)).text, /关联成功/);
  assert.equal(f.sent.at(-1)?.body.msg_seq, 2);
  assert.match((await f.say('/room', who)).text, /AB23/);
  assert.match((await f.say('/room', { ...who, group: 'g2' })).text, /关联/);
  assert.match((await f.say(cmd)).text, /过期/);
});

test('建房与宣传完全相同，按钮在单聊自动发送、群聊填入，纯文本保留命令', async () => {
  const f = fixture();
  await f.bind();
  const { groupRoom, ...reply } = await f.group('/room');
  assert.equal(groupRoom, 'created');
  assert.deepEqual(reply, await f.say('/room ab23'));
  assert.deepEqual(reply, await f.say('/RoOm ab23'));
  assert.match(reply.text, /候选 26\/60/);
  assert.match(reply.text, /想吃 面食/);
  for (const group of [true, false]) {
    const inline = render(reply, group, 'inline');
    assert.ok('markdown' in inline);
    assert.ok(
      inline.markdown.content.startsWith('**今天吃什么 · AB23 · 等待就绪**  \n就绪 0/1　候选 26/60'),
    );
    assert.doesNotMatch(inline.markdown.content, /已抽 0 次|点击|\/join AB23|房主可/);
    assert.doesNotMatch(inline.markdown.content, /（房主）/);
    assert.ok(inline.markdown.content.includes('　[房间详情]'));
    const tag = group ? 'qqbot-cmd-input' : 'qqbot-cmd-enter';
    assert.ok(inline.markdown.content.includes(`<${tag} text="${encodeURIComponent('/join AB23')}"`));
    if (group) assert.doesNotMatch(inline.markdown.content, /qqbot-cmd-enter/);
    const rich = render(reply, group, 'keyboard');
    assert.ok('keyboard' in rich);
    assert.doesNotMatch(inline.markdown.content, /\n\s*\n/);
    assert.doesNotMatch(rich.markdown.content, /\n\s*\n/);
    assert.ok(rich.markdown.content.startsWith('**今天吃什么 · AB23 · 等待就绪**'));
    const action = rich.keyboard!.content.rows[0].buttons[0].action;
    assert.deepEqual([action.type, action.data, action.enter], [2, '/join AB23', !group]);
  }
  assert.match(JSON.stringify(render(reply, true, 'text')), /\/join AB23/);
  assert.doesNotMatch(JSON.stringify(render(reply, true, 'text')), /\*\*/);
  assert.ok(!parseMessage({ op: 0, t: 'GROUP_MESSAGE_CREATE', d: {} }));
  assert.match((await f.say('/room O01I')).text, /4 位/);
  assert.match((await f.say('/room ABCD')).text, /找不到/);
});

test('成员昵称和地区用空格补齐，群聊消息不含制表符', async () => {
  const r = sampleRoom();
  const base = { ...r.members[0], ready: true, likes: [], blacklistCount: 2 };
  r.members = [
    { ...base, username: 'fwj', region: '重辣星人' },
    { ...base, username: 'sgc', region: '哈基米', isHost: false, blacklistCount: 1 },
    { ...base, username: 'yxr', region: 'Orz', isHost: false, dislikes: ['姑苏浇头面', '春禾苑'] },
    { ...base, username: '小林', region: '上海', isHost: false, ready: false, blacklistCount: 0 },
  ];
  const reply = card(r, config.SITE_ORIGIN);
  const expected = [
    '✓ fwj\u2002　重辣星人　拉黑 2',
    '✓ sgc\u2002　哈基米　　拉黑 1',
    '✓ yxr\u2002　Orz　　\u2002　拉黑 2　不吃 姑苏浇头面、春禾苑',
    '○ 小林　上海',
  ];
  assert.deepEqual(reply.text.split('\n').filter((s) => /^[✓○]/.test(s)), expected);
  const f = fixture();
  await f.bot.qq.send({ id: 'm', user: 'u', group: 'g', text: '/room' }, reply);
  assert.ok(f.sent[0].body.markdown.content.includes(expected.join('  \n')));
  assert.doesNotMatch(f.sent[0].body.markdown.content, /\t/);
});

test('大区操作紧随区域名，群聊显示短标签，私聊保留直接发送与版本校验', async () => {
  const f = fixture();
  await f.bind();
  const menu = await f.group('/area AB23');
  for (const group of [true, false]) {
    const rendered = render(menu, group, 'inline');
    assert.ok('markdown' in rendered);
    const content = decodeURIComponent(rendered.markdown.content);
    const lines = content.split('\n\n');
    assert.equal(lines[0], '**参与大区域 · AB23（✓ 已选）**');
    for (const [i, area] of f.room.groups.entries()) {
      const selected = f.room.groupIds.includes(area.id);
      const cmd = `/area AB23 ${selected ? '-' : '+'}${i + 1} v1`;
      const row = lines[i + 1];
      assert.ok(row.includes(area.name + '　<qqbot-cmd-' + (group ? 'input' : 'enter')));
      assert.ok(row.includes(`text="${cmd}"`));
      if (group) assert.ok(row.includes(`show="${selected ? '移除' : '选中'}"`));
      assert.equal(content.split(cmd).length, 2);
    }
  }
  const plain = render(menu, true, 'text');
  assert.ok(typeof plain.content === 'string');
  assert.match(plain.content, /\/area AB23 1,3/);
  assert.doesNotMatch(plain.content, /\*\*|<qqbot| v1/);
  const keyboard = render(menu, true, 'keyboard');
  assert.ok('keyboard' in keyboard);
  assert.doesNotMatch(keyboard.markdown.content, /<qqbot-cmd/);
  assert.equal(keyboard.keyboard!.content.rows[0].buttons[0].action.data, '/area AB23 -1 v1');
  f.room.viewer.canManage = false;
  const readOnly = render(await f.group('/area AB23'), true, 'inline');
  assert.ok('markdown' in readOnly);
  assert.doesNotMatch(decodeURIComponent(readOnly.markdown.content), /text="\/area /);
});

test('大区增减、全量选择、空集和过期菜单、权限', async () => {
  const f = fixture();
  await f.bind();
  const menu = await f.group('/area AB23');
  const cmd = menu.buttons![2][1];
  await f.group(cmd);
  assert.equal(f.siteCalls.at(-1)?.method, 'PUT');
  assert.equal(f.room.groupIds.length, 3);
  assert.match((await f.group(cmd)).text, /更新/);
  await f.group('/area AB23 1，3');
  await f.group('/area AB23 -1');
  assert.deepEqual(f.room.groupIds, ['g-jiashi']);
  assert.match((await f.group('/area AB23 -3')).text, /至少/);
  f.room.viewer.canManage = false;
  assert.match((await f.group('/area AB23 +1')).text, /仅房主/);
  assert.match((await f.group('/draw AB23')).text, /仅房主/);
  assert.match((await f.group('/prefs')).text, /Issue #8/);
});

test('加入并就绪触发自动抽大区，抽店、重抽、重复点击、关闭', async () => {
  const f = fixture();
  await f.bind();
  await f.group('/ready AB23');
  f.room.viewer = { canManage: false, joined: false, ready: false };
  const joined = await f.group('/join AB23');
  assert.deepEqual(f.siteCalls.at(-1)?.body, { ready: true, version: 2 });
  assert.match(joined.text, /12 个共同候选/);
  f.room.viewer.canManage = true;
  const cmd = joined.buttons!.find(([label]) => label === '抽饭店')![1];
  assert.match((await f.group(cmd)).text, /春禾苑/);
  assert.match((await f.group(cmd)).text, /更新/);
  assert.match((await f.group('/redraw AB23')).text, /秋谷苑/);
  assert.equal(f.siteCalls.at(-1)?.body.redraw, true);
  assert.match((await f.group('/redrawarea AB23')).text, /已选大区/);
  assert.deepEqual(f.siteCalls.at(-1)?.body, { version: 5, stage: 'group', redraw: false });
  f.room.status = 'closed';
  assert.match((await f.group('/draw AB23')).text, /已关闭/);
  assert.equal(f.siteCalls.at(-1)?.method, 'GET');
});

test('抽中大区和餐厅加粗，候选数、理由和备注保留普通字重', () => {
  const room = sampleRoom();
  room.drawState.lockedGroupId = 'g-campus';
  room.drawState.groupCandidateCount = 12;
  const area = render(card(room, config.SITE_ORIGIN), true, 'inline');
  assert.ok('markdown' in area);
  assert.ok(area.markdown.content.includes('**抽中大区　校内餐厅**（12 个共同候选）'));
  assert.doesNotMatch(area.markdown.content, /同济新天地/);

  room.status = 'drawn';
  room.drawState.egg = 'kfc';
  room.resultRestaurant = { name: '春禾苑牛肉面', zoneName: '校内餐厅', note: '一楼' };
  room.resultReason = '符合共同选择';
  const reply = card(room, config.SITE_ORIGIN);
  for (const format of ['inline', 'keyboard'] as const) {
    const rich = render(reply, false, format);
    assert.ok('markdown' in rich);
    assert.ok(rich.markdown.content.includes('**抽中大区　校内餐厅**（12 个共同候选）'));
    assert.ok(
      rich.markdown.content.includes(
        '**今天吃　春禾苑牛肉面 · 校内餐厅**  \n符合共同选择  \n备注　一楼',
      ),
    );
  }
  const plain = render(reply, false, 'text');
  assert.ok(typeof plain.content === 'string');
  assert.doesNotMatch(plain.content, /\*\*/);
});

test('单人抽取、成员取消就绪退出、彩蛋与文本转义', async () => {
  const f = fixture();
  await f.bind();
  f.room.viewer = { canManage: false, joined: false, ready: false };
  await f.group('/join AB23');
  assert.match((await f.group('/unready AB23')).text, /退出房间/);
  f.room.viewer = { canManage: true, joined: true, ready: false };
  assert.match((await f.say('/draw AB23')).text, /已选大区/);
  assert.match((await f.say('/draw AB23')).text, /已开奖/);
  f.room.drawState.egg = 'kfc';
  f.room.members[0].username = '<qqbot-at-everyone />\n[link](url)';
  const text = card(f.room, config.SITE_ORIGIN).text;
  assert.match(text, /彩蛋/);
  assert.doesNotMatch(text, /<qqbot|\[link\]/);
});

test('拒绝站外临时链接，Markdown 不可用时降级并复用访问凭证', async () => {
  const site = new Site(config, async () =>
    Response.json({
      authorizationUrl: 'https://evil.example/bot/authorize/' + 'a'.repeat(40),
      expiresAt: expiry(),
    }),
  );
  await assert.rejects(site.login('state', 'key'), /UNSAFE_LINK/);
  const types: number[] = [];
  let tokens = 0;
  const qq = new QQ(config, async (url, init) => {
    if (String(url).endsWith('getAppAccessToken')) {
      tokens++;
      return Response.json({ access_token: 'x', expires_in: 7200 });
    }
    const type = JSON.parse(init?.body as string).msg_type;
    types.push(type);
    return type === 2 ? Response.json({ code: 305007 }, { status: 400 }) : Response.json({ id: 'sent' });
  });
  await qq.send({ id: 'a', user: 'b', text: '/room' }, card(sampleRoom(), config.SITE_ORIGIN));
  assert.deepEqual(types, [2, 0]);
  assert.equal(tokens, 1);
});
