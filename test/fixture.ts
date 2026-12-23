import assert from 'node:assert/strict';
import { Bot } from '../src/bot.ts';
import { ConfigSchema } from '../src/config.ts';
import { QQ, type Message } from '../src/qq.ts';
import { Site, type Room } from '../src/site.ts';
import { Store } from '../src/store.ts';

export const config = ConfigSchema.parse({
  QQ_APP_ID: '11111111',
  QQ_APP_SECRET: 'DG5g3B4j9X2KOErG',
  SITE_ORIGIN: 'https://eat.example',
  SITE_SHARED_SECRET: 'a'.repeat(64),
  BOT_STORAGE_KEY: 'b'.repeat(64),
  DB_FILE: ':memory:',
});
export const expiry = () => new Date(Date.now() + 300000).toISOString();
export const ticket = 'x'.repeat(40);
export const accessToken = 'site-test-token-'.repeat(3);
export const owner = {
  username: '小林',
  region: '上海',
  ready: false,
  isHost: true,
  likes: ['面食'],
  dislikes: [],
  blacklistCount: 1,
  noExplore: false,
};
export function sampleRoom(): Room {
  return {
    code: 'AB23',
    version: 1,
    hostUsername: '小林',
    status: 'open',
    drawCount: 0,
    remainingCount: 26,
    totalCount: 60,
    groups: [
      { id: 'g-campus', name: '校内餐厅' },
      { id: 'g-xintiandi', name: '同济新天地' },
      { id: 'g-jiashi', name: '嘉实' },
    ],
    groupIds: ['g-campus', 'g-xintiandi'],
    members: [{ ...owner }],
    viewer: { canManage: true, joined: true, ready: false },
    drawState: { lockedGroupId: null, exhausted: false, egg: null, relaxNotes: [] },
    resultRestaurant: null,
    resultReason: null,
  };
}

export function fixture(siteApiOrigin?: string) {
  const store = new Store(config);
  const room = sampleRoom();
  const siteCalls: { path: string; method: string; body: any; key?: string }[] = [];
  const approvals = new Map<string, unknown>();
  const sent: { url: string; body: any }[] = [];
  const reject = (code: string) => Response.json({ error: { code }, code }, { status: 400 });
  const http: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init!.headers);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url === 'https://api.bot.qq.com/app/getAppAccessToken') {
      assert.deepEqual(body, { appId: config.QQ_APP_ID, clientSecret: config.QQ_APP_SECRET });
      return Response.json({ access_token: 'qq-test', expires_in: '7200' });
    }
    if (url.startsWith('https://api.bot.qq.com/v2/')) {
      assert.equal(headers.get('authorization'), 'QQBot qq-test');
      sent.push({ url, body });
      if (body.msg_seq === 2 && url.includes('/users/') && !url.endsWith('/users/u1/messages'))
        return reject('40034024');
      return Response.json({ id: 'reply-id' });
    }
    const prefix = (siteApiOrigin ?? config.SITE_ORIGIN) + '/api/bot/v1';
    assert.ok(url.startsWith(prefix));
    const path = url.slice(prefix.length);
    if (path === '/events')
      return new Response(
        new ReadableStream({
          start(c) {
            init?.signal?.addEventListener('abort', () => c.close(), { once: true });
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const key = headers.get('idempotency-key') ?? undefined;
    if (init?.method !== 'GET') assert.match(key!, /^[a-f0-9]{64}$/);
    assert.equal(headers.get('x-bot-secret'), config.SITE_SHARED_SECRET);
    siteCalls.push({ path, method: init!.method!, body, key });
    if (path === '/authorizations') {
      approvals.set(body.state, { status: 'pending', expiresAt: expiry() });
      return Response.json({
        authorizationUrl: config.SITE_ORIGIN + '/bot/authorize/' + ticket,
        expiresAt: expiry(),
      });
    }
    if (path.startsWith('/authorizations/')) {
      assert.equal(init?.method, 'GET');
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.body, undefined);
      assert.ok(!headers.has('authorization') && !key);
      const state = path.split('/').at(-1)!;
      assert.match(state, /^[a-f0-9]{64}$/);
      if (!approvals.has(state))
        return Response.json({ error: { code: 'AUTH_NOT_FOUND' } }, { status: 404 });
      const data = approvals.get(state) as { status: string };
      if (data.status === 'approved') approvals.set(state, { status: 'consumed' });
      return Response.json(data);
    }
    assert.equal(headers.get('authorization'), 'Bearer ' + accessToken);
    if (path === '/revoke') return Response.json({ ok: true });
    if (path === '/web-login') {
      return Response.json({
        loginUrl: (siteApiOrigin ?? config.SITE_ORIGIN) + '/bot/login/' + ticket,
        expiresAt: expiry(),
      });
    }
    if (path === '/rooms' || path === '/rooms/AB23') return Response.json({ room });
    if (!path.startsWith('/rooms/AB23/')) return reject('ROOM_NOT_FOUND');
    if (body.version !== room.version) return reject('STALE_VERSION');
    room.version++;
    if (path.endsWith('/groups')) room.groupIds = body.groupIds;
    if (path.endsWith('/join')) {
      room.viewer.joined = true;
      room.members.push({ ...owner, username: '小周', isHost: false, ready: true });
    }
    if ('ready' in body) {
      room.viewer.ready = body.ready;
      const i = room.viewer.canManage ? 0 : 1;
      if (i && !body.ready) {
        room.members.pop();
        room.viewer.joined = false;
      } else room.members[i].ready = body.ready;
    }
    if (
      body.stage === 'group' ||
      (!room.drawState.lockedGroupId && room.members.length > 1 && room.members.every((m) => m.ready))
    ) {
      room.drawState.lockedGroupId = room.groupIds[0];
      room.drawState.groupCandidateCount = 12;
      room.resultRestaurant = null;
      room.resultReason = null;
      room.status = 'open';
    } else if (body.stage === 'place') {
      room.status = 'drawn';
      room.drawCount++;
      room.resultRestaurant = {
        name: body.redraw ? '秋谷苑拌饭' : '春禾苑牛肉面',
        zoneName: '校内餐厅',
      };
      room.resultReason = '符合共同选择';
    }
    return Response.json({ room });
  };
  const site = new Site({ ...config, SITE_API_ORIGIN: siteApiOrigin }, http);
  const bot = new Bot(store, site, new QQ(config, http));
  let seq = 0;
  const say = (text: string, opts: Partial<Message> = {}) => {
    const id = 'm' + ++seq;
    return bot.handle({ user: 'u1', union: 'common', text, id, ...opts }, store.hash(id));
  };
  const group = (text: string) => say(text, { user: 'member1', group: 'g1' });
  const grant = () => ({
    state: siteCalls.findLast((c) => c.path === '/authorizations')!.body.state,
    accessToken,
    expiresAt: expiry(),
  });
  const approve = (g = grant()) =>
    approvals.set(g.state, { status: 'approved', accessToken: g.accessToken, expiresAt: g.expiresAt });
  const bind = async (union = 'common') => {
    await say('/login', { union });
    approve();
    await bot.auth.pollPending();
    assert.ok(store.get('token:u1'));
  };
  return { room, store, bot, approvals, approve, say, group, bind, grant, siteCalls, sent };
}
