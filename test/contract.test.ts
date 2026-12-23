import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { ConfigSchema } from '../src/config.ts';
import { Bot } from '../src/bot.ts';
import { Site, GrantSchema, RoomSchema } from '../src/site.ts';
import { config, fixture, expiry, accessToken, ticket } from './fixture.ts';

test('API 直连本机，授权和房间链接仍指向公网', async (t) => {
  const local = 'http://127.0.0.1:3000';
  const c = ConfigSchema.parse({ ...config, SITE_API_ORIGIN: local });
  assert.equal(ConfigSchema.safeParse({ ...c, SITE_API_ORIGIN: local + '/api' }).success, false);
  assert.equal(ConfigSchema.safeParse({ ...c, SITE_ORIGIN: local }).success, false);
  const f = fixture(c.SITE_API_ORIGIN);
  t.after(() => f.store.db.close());
  const path = '/bot/authorize/' + ticket;
  assert.equal((await f.say('/login')).link?.[1], config.SITE_ORIGIN + path);
  f.approve();
  await f.bot.auth.pollPending();
  assert.equal((await f.group('吃什么')).link?.[1], config.SITE_ORIGIN + '/room/AB23');
  assert.equal((await f.say('/prefs')).link?.[1], config.SITE_ORIGIN);
  await f.say('/logout');
  assert.equal(f.siteCalls.at(-1)?.path, '/revoke');
  const site = new Site(c, async () =>
    Response.json({ authorizationUrl: local + path, expiresAt: expiry() }),
  );
  assert.equal((await site.login('state', 'key')).link, config.SITE_ORIGIN + path);
});

test('授权链接、令牌和房间快照符合接口约定', async (t) => {
  const f = fixture();
  t.after(() => f.store.db.close());
  const login = await f.say('/login');
  assert.equal(login.link?.[1], config.SITE_ORIGIN + '/bot/authorize/' + ticket);
  const grant = GrantSchema.parse(f.grant());
  f.approve(grant);
  await f.bot.auth.pollPending();
  assert.deepEqual(f.store.get('token:u1'), grant);
  assert.equal(GrantSchema.safeParse({ ...grant, accessToken: '' }).success, false);
  assert.deepEqual(RoomSchema.parse(f.room), f.room);
  assert.equal(RoomSchema.safeParse({ ...f.room, groupIds: ['unknown'] }).success, false);
});

test('登录请求乱序返回，只有最后一次可以绑定，未完成的请求可取消', async () => {
  const f = fixture();
  const result = Promise.withResolvers<{ link: string; expiry: number }>();
  const login = f.bot.site.login.bind(f.bot.site);
  f.bot.site.login = async () => result.promise;
  const slow = f.say('/login');
  f.bot.site.login = login;
  await f.bind();
  result.resolve({ link: 'https://eat.example/old', expiry: Date.now() + 10000 });
  assert.match((await slow).text, /替代/);
  assert.match((await f.say('/status')).text, /已绑定/);
  await f.say('/logout');
  await f.say('/login');
  const pending = f.grant();
  await f.say('/logout');
  f.approve(pending);
  await f.bot.auth.pollPending();
  assert.equal(f.store.get('token:u1'), undefined);
});

test('重启后读取加密授权，网站令牌失效时清理本地绑定', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'eatwhat-bot-test-'));
  const c = { ...config, DB_FILE: join(dir, 'bot.sqlite') };
  const f = fixture();
  const first = new Store(c);
  const grant = { state: 'f'.repeat(64), accessToken, expiresAt: expiry() };
  first.set('token:u1', grant, Date.parse(grant.expiresAt));
  first.db.close();
  const second = new Store(c);
  t.after(() => {
    second.db.close();
    f.store.db.close();
    rmSync(dir, { recursive: true });
  });
  assert.deepEqual(second.get('token:u1'), grant);
  const site = new Site(c, async () =>
    Response.json({ error: { code: 'TOKEN_INVALID' } }, { status: 401 }),
  );
  const bot = new Bot(second, site, f.bot.qq);
  const reply = await bot.handle({ user: 'u1', id: 'a', text: '/room' }, 'key');
  assert.match(reply.text, /授权已失效/);
  assert.equal(second.get('token:u1'), undefined);
});

test('站点拒绝并发写入时不重试抽取，不展示站点返回的原始错误', async () => {
  const f = fixture();
  await f.bind();
  const http = f.bot.site.http;
  let writes = 0;
  f.bot.site.http = async (url, init) => {
    if (init?.method === 'GET') return http(url, init);
    writes++;
    return Response.json({ error: { code: 'STALE_VERSION', message: accessToken } }, { status: 409 });
  };
  const reply = await f.group('/draw AB23');
  assert.match(reply.text, /刷新/);
  assert.ok(!reply.text.includes(accessToken));
  assert.equal(writes, 1);
});

test('私聊 /web 生成一次性免密登录链接，群聊禁止并校验链接安全性', async (t) => {
  const local = 'http://127.0.0.1:3000';
  const f = fixture(local);
  t.after(() => f.store.db.close());

  // 未绑定时提示 /login
  assert.match((await f.say('/web')).text, /\/login/);

  await f.bind();

  // 群聊严禁签发个人免登链接
  const groupReply = await f.group('/web');
  assert.match(groupReply.text, /仅限私聊/);
  assert.equal(groupReply.link, undefined);
  assert.equal(
    f.siteCalls.some((c) => c.path === '/web-login'),
    false,
  );

  // 私聊 /web 返回公网免登链接（即使 SITE_API_ORIGIN 为本机地址）
  const homeReply = await f.say('/web');
  assert.equal(homeReply.link?.[1], config.SITE_ORIGIN + '/bot/login/' + ticket);
  assert.deepEqual(f.siteCalls.at(-1)?.body, {});

  // 私聊 /web ab23 携带归一化房间重定向路径
  const roomReply = await f.say('/web ab23');
  assert.equal(roomReply.link?.[1], config.SITE_ORIGIN + '/bot/login/' + ticket);
  assert.deepEqual(f.siteCalls.at(-1)?.body, { redirect: '/room/AB23' });

  // 非法房间号或多余参数被拦截
  assert.match((await f.say('/web INVALID')).text, /房间号格式无效/);
  assert.match((await f.say('/web AB23 extra')).text, /用法/);

  // Site.webLogin 拒绝不安全链接
  const unsafeSite = new Site(config, async () =>
    Response.json({
      loginUrl: 'https://evil.example/bot/login/' + ticket,
      expiresAt: expiry(),
    }),
  );
  await assert.rejects(unsafeSite.webLogin(accessToken, 'a'.repeat(64)), /UNSAFE_LINK/);
});
