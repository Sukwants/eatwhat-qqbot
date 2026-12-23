import { Authorizations, linkGuide } from './authorization.ts';
import { Groups } from './groups.ts';
import type { Llm } from './llm.ts';
import type { Message, QQ, Reply } from './qq.ts';
import { card, handleRoom, help, roomCommands } from './rooms.ts';
import { codePattern, type Grant, type Room, Site, SiteError } from './site.ts';
import type { Store } from './store.ts';

const minute = 60000;
type Alias = { user: string; state: string };
type Pair = { identity: string; msgId: string };
const errors: Record<string, string> = {
  ROOM_NOT_FOUND: '找不到房间，请核对房间号。',
  ROOM_CLOSED: '该房间已关闭。',
  FORBIDDEN: '网站拒绝了操作，请确认房间权限。',
  NOT_MEMBER: '请先加入房间。',
  NOT_READY: '还有成员未就绪。',
  NO_CANDIDATES: '没有共同候选，请调整大区或在网站检查本轮条件。',
  INVALID_GROUPS: '大区不可用，请重新查看列表。',
  STALE_VERSION: '房间已更新，请刷新房间后重试。',
  INVALID_STAGE: '抽取阶段已变更，请刷新房间。',
  RATE_LIMITED: '操作太频繁，请稍后再试。',
};

export class Bot {
  store: Store;
  site: Site;
  qq: QQ;
  groups: Groups;
  auth: Authorizations;
  llm?: Llm;
  private groupQueues = new Map<string, Promise<void>>();
  constructor(store: Store, site: Site, qq: QQ, llm?: Llm) {
    this.store = store;
    this.groups = new Groups(store);
    this.site = site;
    this.qq = qq;
    this.auth = new Authorizations(store, site, qq);
    this.llm = llm;
  }

  private identity(m: Message) {
    return 'group:' + m.group + ':' + m.user;
  }

  private pairPrompt(m: Message): Reply {
    const code = this.store
      .hash('pair:' + m.id)
      .slice(0, 10)
      .toUpperCase();
    this.store.set('pair:' + code, { identity: this.identity(m), msgId: m.id }, Date.now() + 5 * minute);
    return {
      text: `本群关联码仅限本人使用，5 分钟内有效。未授权请先加机器人为好友，私聊 /login 授权。\n请私聊发送以下指令完成关联\n/link ${code}`,
    };
  }

  private async pair(m: Message, code: string, grant: Grant): Promise<Reply> {
    const k = 'pair:' + code.toUpperCase();
    const pair = this.store.get<Pair>(k);
    if (!pair) return { text: '关联码无效或已过期。请在群里 @机器人 /link 获取新码。' };
    try {
      // QQ requires the target C2C user to be the author of this group message.
      // This is a separate passive reply, using sequence 2 of the original group message.
      await this.qq.send({ ...m, id: pair.msgId }, { text: '正在确认你刚才发送的群消息。' }, 2);
    } catch {
      return { text: 'QQ 未能验证群消息。请确认已加机器人为好友，并使用自己发起的关联码。' };
    }
    if (!this.store.get(k) || this.store.get<Grant>('token:' + m.user)?.state !== grant.state)
      return { text: '关联已过期，请重试。' };
    this.store.set(pair.identity, { user: m.user, state: grant.state }, Date.parse(grant.expiresAt));
    this.groups.remember(pair.identity.split(':')[1], { user: m.user, state: grant.state });
    this.store.delete(k);
    return { text: '关联成功。现在可以回群使用机器人了，之前未执行的指令请重新发送。' };
  }

  handle(m: Message, key: string) {
    return this.ordered(m, () => this.dispatch(m, key));
  }

  async ordered<T>(m: Message, work: () => Promise<T>): Promise<T> {
    const group = m.group;
    if (!group || m.chat) return work();
    return this.withGroup(group, work);
  }

  async withGroup<T>(group: string, work: () => Promise<T>): Promise<T> {
    // Serialize the lookup and mutation together, including explicit new rooms.
    const previous = this.groupQueues.get(group);
    const { promise: current, resolve: release } = Promise.withResolvers<void>();
    this.groupQueues.set(group, current);
    try {
      await previous;
      return await work();
    } finally {
      release();
      if (this.groupQueues.get(group) === current) this.groupQueues.delete(group);
    }
  }

  private async groupRoom(group: string, token: string, key: string, reuse: boolean): Promise<Reply> {
    const g = this.groups.register(group);
    const binding = g.binding;
    const invitation =
      !binding && g.broadcast && !g.muted && g.invite && g.invite.until > Date.now()
        ? g.invite
        : undefined;
    const target = binding ?? invitation;
    const code = reuse && target?.code;
    if (code) {
      const room = await this.site.room(token, code).catch((e) => {
        if (e instanceof SiteError && ['ROOM_NOT_FOUND', 'ROOM_CLOSED'].includes(e.message)) return;
        throw e;
      });
      if (
        room?.status === 'open' &&
        (!room.roomId || target.roomId === code || target.roomId === room.roomId) &&
        (invitation || this.groups.present(g, room) !== false)
      ) {
        const updated = room.viewer.joined
          ? room
          : await this.site.room(token, code, {
              key,
              path: '/join',
              body: { ready: true, version: room.version },
            });
        this.observe(group, updated, true);
        return { ...card(updated, this.site.config.SITE_ORIGIN), groupRoom: 'existing' };
      }
    }
    const created = await this.site.room(token, undefined, { key, path: '', body: {} });
    this.observe(group, created, true);
    return { ...card(created, this.site.config.SITE_ORIGIN), groupRoom: 'created' };
  }

  private observe(group: string, room: Room, bind: boolean) {
    const g = this.groups.get(group);
    if (!g) return;
    const roomId = room.roomId ?? room.code;
    if (!bind && g.binding?.roomId !== roomId && g.binding?.roomId !== room.code) return;
    if (room.status === 'closed' || (!bind && this.groups.present(g, room) === false)) delete g.binding;
    else {
      g.binding = { code: room.code, roomId, version: room.version };
      delete g.invite;
    }
    this.groups.save(g);
  }

  async dispatch(m: Message, key: string): Promise<Reply> {
    if (m.group) this.groups.register(m.group);
    if (m.chat && this.llm) return this.llm.reply(m);
    const parts = m.text.split(/\s+/);
    parts[0] = parts[0].toLowerCase();
    const [cmd, arg] = parts;
    if (cmd === '/broadcast') {
      if (!m.group) return { text: '请在群里使用 /broadcast。' };
      const g = this.groups.register(m.group);
      if (arg) {
        if (m.role !== 'admin' && m.role !== 'owner') return { text: '仅群主和管理员可修改广播设置。' };
        if (parts.length !== 2 || !['on', 'off'].includes(arg))
          return { text: '请使用 /broadcast on 或 /broadcast off。' };
        g.broadcast = arg === 'on';
        if (!g.broadcast) delete g.invite;
        this.groups.save(g);
      }
      return {
        text:
          '本群摇人广播已' +
          (g.broadcast ? '开启' : '关闭') +
          '。' +
          (g.muted ? 'QQ 已禁止主动消息。' : ''),
      };
    }
    if (cmd === '/prefs')
      return {
        text: '本轮条件只在网站「我的」中设置个人缺省值（关联 Issue #8）。建房或首次加入时采用，已加入的房间不会被覆盖。群里用 /area 房间号 修改参与范围。',
        link: ['前往网站', this.site.config.SITE_ORIGIN],
      };
    const meal = m.group && m.text === '吃什么';
    if (!meal && !roomCommands.has(cmd) && !['/status', '/login', '/logout', '/link', '/web'].includes(cmd))
      return help;
    if (m.group && ['/login', '/logout', '/status', '/web'].includes(cmd))
      return { text: '账号操作仅限私聊，请私聊机器人发送 ' + cmd + '。' };
    if (m.group && cmd === '/link') return this.pairPrompt(m);
    if (cmd === '/link' && !arg) return { text: '尚未绑定网站账号时，请先私聊 /login。\n' + linkGuide };
    const alias = m.group
      ? (m.union && this.store.get<Alias>('union:' + m.union)) || this.store.get<Alias>(this.identity(m))
      : undefined;
    const user = m.group ? alias?.user : m.user;
    const grant = user ? this.store.get<Grant>('token:' + user) : undefined;
    if (m.group && (!alias || grant?.state !== alias.state)) return this.pairPrompt(m);
    if (m.group && alias) this.groups.remember(m.group, alias);
    try {
      if (cmd === '/login') {
        if (grant) return { text: '已绑定。如需切换账号，请先 /logout。\n' + linkGuide };
        return await this.auth.login(m, key);
      }
      if (cmd === '/logout') this.auth.cancel(m.user);
      if (cmd === '/status' && !grant) {
        const text = this.auth.status(m.user);
        if (text) return { text };
      }
      if (!grant || !user)
        return m.group
          ? this.pairPrompt(m)
          : {
              text:
                cmd === '/logout'
                  ? '已取消待处理的授权，当前未绑定。'
                  : '尚未绑定或授权已过期，请私聊发送 /login。',
            };
      if (cmd === '/status')
        return { text: '已绑定。发送 /room 创建房间，或 /help 查看指令。\n' + linkGuide };
      if (cmd === '/web') {
        if (parts.length > 2) return { text: '用法：/web 或 /web 房间号（例如 /web AB23）。' };
        let redirect: string | undefined;
        if (arg) {
          const code = arg.toUpperCase();
          if (!codePattern.test(code))
            return { text: '房间号格式无效，请发送 /web 或 /web 房间号（4 位字母数字）。' };
          redirect = '/room/' + code;
        }
        const { link } = await this.site.webLogin(grant.accessToken, key, redirect);
        return {
          text: '一次性自动登录链接仅限本人使用，2 分钟内有效，请勿转发给他人。在 QQ 内置浏览器打开即可免密登录。',
          link: [redirect ? '免密进房' : '免密登录网站', link],
        };
      }
      if (cmd === '/link') return await this.pair(m, arg ?? '', grant);
      if (cmd === '/logout') {
        await this.site.revoke(grant.accessToken, key);
        this.store.delete('token:' + user);
        return { text: '已解除网站授权。' };
      }
      if (m.group && (meal || (cmd === '/room' && !arg)))
        return await this.groupRoom(m.group, grant.accessToken, key, !!meal);
      return await handleRoom(this.site, grant.accessToken, key, parts, (room) => {
        if (m.group)
          this.observe(
            m.group,
            room,
            cmd === '/join' && room.viewer.joined && !this.groups.get(m.group)?.binding,
          );
      });
    } catch (e) {
      if (e instanceof SiteError) {
        if (e.message === 'TOKEN_INVALID') {
          if (grant && this.store.get<Grant>('token:' + user)?.state === grant.state)
            this.store.delete('token:' + user);
          return { text: '授权已失效，请私聊 /login。' };
        }
        if (Object.hasOwn(errors, e.message)) return { text: errors[e.message] };
      }
      console.warn('网站请求失败', e instanceof Error ? e.name : 'unknown');
      return { text: '暂时无法确认网站操作结果，请稍后查看网站或刷新房间，避免重复操作。' };
    }
  }
}
