import { z } from 'zod';
import type { Config } from './config.ts';

export const codePattern = /^[A-HJ-NP-Z2-9]{4}$/;
const count = z.int().nonnegative();
const id = z.string().min(1);
const member = z.object({
  userId: id.optional(),
  username: id,
  region: z.string(),
  isHost: z.boolean(),
  ready: z.boolean(),
  likes: z.array(z.string()).max(2),
  dislikes: z.array(z.string()).max(2),
  blacklistCount: count,
  noExplore: z.boolean(),
});

export const RoomSchema = z
  .object({
    roomId: id.optional(),
    code: z.string().regex(codePattern),
    version: count,
    hostUsername: id,
    status: z.enum(['open', 'drawn', 'closed']),
    drawCount: count,
    remainingCount: count,
    totalCount: count,
    groups: z.array(z.object({ id, name: id })).min(1),
    groupIds: z.array(id).min(1),
    members: z.array(member).min(1),
    viewer: z.object({ canManage: z.boolean(), joined: z.boolean(), ready: z.boolean() }),
    drawState: z.object({
      lockedGroupId: id.nullable(),
      groupCandidateCount: count.optional(),
      exhausted: z.boolean(),
      egg: z.literal('kfc').nullable(),
      relaxNotes: z.array(z.string()),
    }),
    resultRestaurant: z.object({ name: id, zoneName: id, note: z.string().nullish() }).nullable(),
    resultReason: z.string().nullable(),
  })
  .refine((r) => {
    const ids = new Set(r.groups.map((g) => g.id));
    return (
      ids.size === r.groups.length &&
      r.groupIds.every((g) => ids.has(g)) &&
      (!r.drawState.lockedGroupId || ids.has(r.drawState.lockedGroupId)) &&
      (r.status === 'closed' || (r.status === 'drawn') === !!r.resultRestaurant)
    );
  });
export type Room = z.infer<typeof RoomSchema>;

export const GrantSchema = z
  .object({
    userId: id.optional(),
    state: z.string().regex(/^[a-f0-9]{64}$/),
    accessToken: z.string().regex(/^[a-zA-Z0-9._~-]{32,1024}$/),
    expiresAt: z.iso.datetime(),
  })
  .strict();
export type Grant = z.infer<typeof GrantSchema>;

const PollSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending'), expiresAt: z.iso.datetime() }),
  z.object({
    status: z.literal('approved'),
    userId: id.optional(),
    accessToken: GrantSchema.shape.accessToken,
    expiresAt: z.iso.datetime(),
  }),
  z.object({ status: z.enum(['rejected', 'expired', 'consumed']) }),
]);
export type PollResult = z.infer<typeof PollSchema>;

export class SiteError extends Error {}

export class Site {
  config: Config;
  http: typeof fetch;
  constructor(config: Config, http = fetch) {
    this.config = config;
    this.http = http;
  }

  private async request(method: string, path: string, key?: string, token?: string, body?: object) {
    const origin = this.config.SITE_API_ORIGIN ?? this.config.SITE_ORIGIN;
    const response = await this.http(origin + '/api/bot/v1' + path, {
      method,
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-Bot-Secret': this.config.SITE_SHARED_SECRET,
        ...(key && { 'Idempotency-Key': key }),
        ...(token && { Authorization: 'Bearer ' + token }),
      },
      body: body && JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) {
      const parsed = z.object({ error: z.object({ code: z.string() }) }).safeParse(data);
      throw new SiteError(parsed.success ? parsed.data.error.code : 'UNKNOWN');
    }
    return data;
  }

  async login(state: string, key: string) {
    const data = await this.request('POST', '/authorizations', key, undefined, { state });
    const { authorizationUrl, expiresAt } = z
      .object({
        authorizationUrl: z.url(),
        expiresAt: z.iso.datetime(),
      })
      .parse(data);
    const url = new URL(authorizationUrl);
    if (
      (url.origin !== this.config.SITE_ORIGIN && url.origin !== this.config.SITE_API_ORIGIN) ||
      url.username ||
      url.password ||
      !/^\/bot\/authorize\/[a-zA-Z0-9_-]{32,128}$/.test(url.pathname) ||
      url.search ||
      url.hash
    )
      throw new SiteError('UNSAFE_LINK');
    return { link: this.config.SITE_ORIGIN + url.pathname, expiry: Date.parse(expiresAt) };
  }

  async events(cursor: number | undefined, signal: AbortSignal) {
    const origin = this.config.SITE_API_ORIGIN ?? this.config.SITE_ORIGIN;
    const response = await this.http(origin + '/api/bot/v1/events', {
      signal,
      redirect: 'error',
      cache: 'no-store',
      headers: {
        'X-Bot-Secret': this.config.SITE_SHARED_SECRET,
        Accept: 'text/event-stream',
        ...(cursor === undefined ? {} : { 'Last-Event-ID': String(cursor) }),
      },
    });
    if (
      !response.ok ||
      !response.body ||
      !response.headers.get('content-type')?.startsWith('text/event-stream')
    ) {
      await response.body?.cancel();
      throw new SiteError('EVENT_STREAM');
    }
    return response.body;
  }

  async snapshot(roomId: string) {
    const data = await this.request('GET', '/events/rooms/' + encodeURIComponent(roomId));
    const { room } = z.object({ room: RoomSchema }).parse(data);
    if (!room.roomId || (room.roomId !== roomId && room.code !== roomId))
      throw new SiteError('ROOM_MISMATCH');
    return room;
  }

  async me(token: string) {
    return z.object({ userId: id }).parse(await this.request('GET', '/me', undefined, token)).userId;
  }

  async revoke(token: string, key: string) {
    await this.request('POST', '/revoke', key, token, {});
  }

  async webLogin(token: string, key: string, redirect?: string) {
    const body = redirect ? { redirect } : {};
    const data = await this.request('POST', '/web-login', key, token, body);
    const { loginUrl, expiresAt } = z
      .object({
        loginUrl: z.url(),
        expiresAt: z.iso.datetime(),
      })
      .parse(data);
    const url = new URL(loginUrl);
    if (
      (url.origin !== this.config.SITE_ORIGIN && url.origin !== this.config.SITE_API_ORIGIN) ||
      url.username ||
      url.password ||
      !/^\/bot\/login\/[a-zA-Z0-9_-]{32,128}$/.test(url.pathname) ||
      url.search ||
      url.hash
    )
      throw new SiteError('UNSAFE_LINK');
    return { link: this.config.SITE_ORIGIN + url.pathname, expiry: Date.parse(expiresAt) };
  }

  async pollAuthorization(state: string): Promise<PollResult> {
    GrantSchema.shape.state.parse(state);
    return PollSchema.parse(await this.request('GET', '/authorizations/' + state));
  }

  async room(
    token: string,
    code?: string,
    change?: {
      key: string;
      path: '' | '/join' | '/member' | '/groups' | '/draw';
      body: object;
    },
  ): Promise<Room> {
    const method = !change
      ? 'GET'
      : change.path === '/groups'
        ? 'PUT'
        : change.path === '/member'
          ? 'PATCH'
          : 'POST';
    const path = '/rooms' + (code ? '/' + code : '') + (change?.path ?? '');
    const data = await this.request(method, path, change?.key, token, change?.body);
    const { room } = z.object({ room: RoomSchema }).parse(data);
    if (code && room.code !== code) throw new SiteError('ROOM_MISMATCH');
    return room;
  }
}
