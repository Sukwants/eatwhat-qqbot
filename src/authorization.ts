import type { Message, QQ, Reply } from './qq.ts';
import { type Grant, type PollResult, type Site, SiteError } from './site.ts';
import type { Store } from './store.ts';

const minute = 60_000;
export const linkGuide =
  '群聊需关联账号。若未自动关联，请在目标群发 @机器人 /link 获取关联码，再于 5 分钟内私聊发送 /link 关联码。';
type Pending = { user: string; union?: string; msgId?: string; deadline?: number };
const results = {
  approved: '已绑定网站账号。发送 /room 创建房间，或 /help 查看指令。\n' + linkGuide,
  rejected: '已拒绝本次授权。如需绑定，请重新发送 /login。',
  expired: '授权已过期，请重新发送 /login。',
  consumed: '本次令牌已被领取，无法再次获取。请在网站检查已授权设备，再发送 /login。',
  missing: '网站找不到本次授权，请重新发送 /login。',
  failed: '未能完成网站授权，请稍后重新发送 /login。',
};

export class Authorizations {
  private store: Store;
  private site: Site;
  private qq: QQ;
  private active = new Set<string>();

  constructor(store: Store, site: Site, qq: QQ) {
    this.store = store;
    this.site = site;
    this.qq = qq;
  }

  cancel(user: string) {
    const state = this.store.get<string>('login:' + user);
    if (state) this.store.delete('pending:' + state);
    this.store.delete('login:' + user);
    this.store.delete('result:' + user);
  }

  status(user: string): string | undefined {
    if (this.store.get('login:' + user)) return '正在等待网站授权。确认后机器人会自动绑定，请稍候。';
    return this.store.get<string>('result:' + user);
  }

  async login(m: Message, key: string): Promise<Reply> {
    const state = this.store.hash('state:' + key);
    // Reserve before POST so a slower login cannot replace a newer one.
    this.store.transaction(() => {
      this.cancel(m.user);
      this.store.set('login:' + m.user, state, Date.now() + minute);
    });
    try {
      const { link, expiry } = await this.site.login(state, key);
      if (expiry <= Date.now() || expiry > Date.now() + 11 * minute)
        throw new SiteError('INVALID_EXPIRY');
      if (this.store.get('login:' + m.user) !== state)
        return { text: '此登录请求已取消或已被新的登录请求替代。' };

      // The site may allow collection for 60 seconds after last-second approval.
      // Keep the mapping long enough to finish a request already in flight.
      const deadline = expiry + minute;
      const pending: Pending = { user: m.user, union: m.union, msgId: m.id, deadline };
      this.store.transaction(() => {
        this.store.set('pending:' + state, pending, deadline + 15_000);
        this.store.set('login:' + m.user, state, deadline + 15_000);
      });
      const minutes = Math.ceil((expiry - Date.now()) / minute);
      return {
        text: `请在 ${minutes} 分钟内打开网站并确认授权。链接仅供本人使用，请勿转发。确认后会自动绑定，可用 /status 查看。`,
        link: ['授权「今天吃什么」', link],
      };
    } catch (error) {
      if (this.store.get('login:' + m.user) === state) this.cancel(m.user);
      throw error;
    }
  }

  // SQLite is the source of pending states, including requests made before a restart.
  async pollPending() {
    const rows = this.store.db
      .prepare("SELECT k FROM kv WHERE k GLOB 'pending:*' AND expiry > ?")
      .all(Date.now());
    await Promise.all(
      rows.map(async ({ k }) => {
        const state = String(k).slice('pending:'.length);
        if (this.active.has(state)) return;
        this.active.add(state);
        try {
          await this.poll(state);
        } finally {
          this.active.delete(state);
        }
      }),
    );
  }

  private async poll(state: string) {
    const pending = this.store.get<Pending>('pending:' + state);
    if (!pending || this.store.get('login:' + pending.user) !== state) return;
    if (pending.deadline && Date.now() > pending.deadline) return this.finish(state, pending, 'expired');
    let result: PollResult;
    try {
      result = await this.site.pollAuthorization(state);
    } catch (error) {
      // Network failures, 429 and server errors are retried on the next tick.
      if (!(error instanceof SiteError)) return;
      if (error.message === 'AUTH_NOT_FOUND') return this.finish(state, pending, 'missing');
      if (['BOT_UNAUTHORIZED', 'INVALID_REQUEST'].includes(error.message))
        return this.finish(state, pending, 'failed');
      return;
    }
    if (result.status === 'pending') return;
    if (result.status !== 'approved') return this.finish(state, pending, result.status);
    if (Date.parse(result.expiresAt) <= Date.now()) return this.finish(state, pending, 'expired');
    return this.finish(state, pending, {
      state,
      ...(result.userId && { userId: result.userId }),
      accessToken: result.accessToken,
      expiresAt: result.expiresAt,
    });
  }

  private async finish(
    state: string,
    pending: Pending,
    result: Grant | Exclude<keyof typeof results, 'approved'>,
  ) {
    const { user, union, msgId } = pending;
    const grant = typeof result === 'string' ? undefined : result;
    const text = results[typeof result === 'string' ? result : 'approved'];
    const current = this.store.transaction(() => {
      if (this.store.get('login:' + user) !== state) return false;
      this.cancel(user);
      if (grant) {
        const expiry = Date.parse(grant.expiresAt);
        this.store.set('token:' + user, grant, expiry);
        if (union) this.store.set('union:' + union, { user, state }, expiry);
      } else this.store.set('result:' + user, text, Date.now() + 10 * minute);
      return true;
    });
    if (!current) {
      // A cancelled poll may already have consumed a one-time token on the site.
      if (grant)
        await this.site
          .revoke(grant.accessToken, this.store.hash('cancel:' + state))
          .catch(() => console.warn('未能撤销已取消登录的令牌'));
      return;
    }
    if (msgId) {
      await this.qq
        .send({ user, id: msgId, text: '/login' }, { text }, 2)
        .catch(() => console.warn('授权结果通知发送失败，可通过 /status 查看'));
    }
  }
}
