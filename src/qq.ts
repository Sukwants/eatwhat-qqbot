import type { Delivery } from './outbox.ts';
import { z } from 'zod';
import type { Config } from './config.ts';

export type Message = {
  id: string;
  user: string;
  union?: string;
  group?: string;
  text: string;
  chat?: boolean;
  role?: string;
};
export type Button = [label: string, command: string, inline?: { line: number; label: string }];
export type Reply = {
  text: string;
  groupRoom?: 'created' | 'existing';
  bold?: { line: number; length?: number }[];
  buttons?: Button[];
  compactActions?: boolean;
  link?: [label: string, url: string];
};

const openid = z.string().regex(/^[\w-]{1,128}$/);
const event = z.object({
  op: z.literal(0),
  t: z.enum(['GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE']),
  d: z.object({
    id: z.string().min(1),
    content: z.string(),
    mentions: z
      .array(
        z.object({
          is_you: z.boolean().optional(),
          scope: z.string().optional(),
          id: z.string().optional(),
          member_openid: z.string().optional(),
          username: z.string().optional(),
          member_nickname: z.string().optional(),
        }),
      )
      .nullish(),
    group_openid: openid.optional(),
    author: z.object({
      user_openid: openid.optional(),
      member_openid: openid.optional(),
      union_openid: openid.or(z.literal('')).optional(),
      member_role: z.string().optional(),
      bot: z.boolean().optional(),
    }),
  }),
});

export function parseMessage(payload: unknown, allowGroupChat = false): Message | undefined {
  const parsed = event.safeParse(payload);
  if (!parsed.success) return;
  const { t, d } = parsed.data;
  const grouped = t !== 'C2C_MESSAGE_CREATE';
  const user = grouped ? d.author.member_openid : d.author.user_openid;
  let text = d.content.trim();
  if (d.author.bot || !user || (grouped && !d.group_openid)) return;
  let addressed = false;
  if (grouped) {
    const self = d.mentions?.find((m) => m.is_you && m.scope !== 'all');
    addressed = t === 'GROUP_AT_MESSAGE_CREATE' || Boolean(self);
    if (t === 'GROUP_MESSAGE_CREATE' && !self && text !== '吃什么') return;
    const tag = /^<@!?([\w-]+)>/.exec(text);
    if (tag) {
      if (tag[1] === 'all') return;
      if (self && (self.member_openid || self.id) && ![self.member_openid, self.id].includes(tag[1]))
        return;
      text = text.slice(tag[0].length).trimStart();
    } else if (text.startsWith('@') && self) {
      for (const name of [self.member_nickname, self.username]) {
        if (name && text.startsWith('@' + name) && /^\s/.test(text.slice(name.length + 1))) {
          text = text.slice(name.length + 1).trimStart();
          break;
        }
      }
    }
  }
  if (!text.startsWith('/') && !(grouped && text === '吃什么')) {
    if (allowGroupChat && grouped && addressed && text.length > 0) {
      return {
        id: d.id,
        user,
        group: d.group_openid,
        union: d.author.union_openid || undefined,
        text: Array.from(text).slice(0, 500).join(''),
        chat: true,
      };
    }
    return;
  }
  return {
    id: d.id,
    user,
    group: grouped ? d.group_openid : undefined,
    union: d.author.union_openid || undefined,
    ...(grouped && d.author.member_role ? { role: d.author.member_role } : {}),
    text: text.length > 256 ? '/help' : text,
  };
}

type Format = 'keyboard' | 'inline' | 'text';

function commandLink([label, command]: Button, group: boolean) {
  const text = encodeURIComponent(command);
  return group
    ? `<qqbot-cmd-input text="${text}" show="${encodeURIComponent(label)}" reference="false" />`
    : `<qqbot-cmd-enter text="${text}" />`;
}

export function render(reply: Reply, group: boolean, format: Format) {
  const { text, link, buttons } = reply;
  if (format === 'text' || (!buttons?.length && !link)) {
    const actions = reply.compactActions ? buttons?.map(([label, cmd]) => label + ' ' + cmd) : [];
    return { msg_type: 0, content: [text, ...(actions ?? []), link?.[1]].filter(Boolean).join('\n') };
  }
  const lines = text.split('\n');
  for (const { line, length = lines[line].length } of reply.bold ?? []) {
    const value = lines[line];
    lines[line] = `**${value.slice(0, length)}**${value.slice(length)}`;
  }
  const footer: Button[] = [];
  if (format === 'inline') {
    // Only attach actions supplied by the bot, never interpret room text as commands.
    for (const button of buttons ?? []) {
      const [, command, inline] = button;
      if (inline) lines[inline.line] += '　' + commandLink([inline.label, command], group);
      else footer.push(button);
    }
  }
  const lineBreak = reply.compactActions ? '  \n' : '\n\n';
  let content = lines.join(lineBreak);
  const page = link && `[${link[0]}](${link[1]})`;
  const compact = format === 'inline' && reply.compactActions;
  if (page && !compact) content += lineBreak + page;
  if (format === 'inline') {
    if (buttons?.length) {
      if (!reply.compactActions) content += group ? '\n\n点击填入指令，确认后发送' : '\n\n点击直接发送';
      for (let i = 0; i < footer.length; i += 2) {
        content +=
          lineBreak +
          footer
            .slice(i, i + 2)
            .map((b) => commandLink(b, group))
            .join('　');
      }
    }
    if (page && compact) content += (footer.length % 2 ? '　' : lineBreak) + page;
    return { msg_type: 2, markdown: { content } };
  }
  const rows = [];
  // Reserve the final slot for the room link when the area list exceeds five rows.
  const keys = buttons && buttons.length > 10 ? [...buttons.slice(0, 9), ...buttons.slice(-1)] : buttons;
  for (let i = 0; keys && i < keys.length; i += 2) {
    rows.push({
      buttons: keys.slice(i, i + 2).map(([label, command], j) => ({
        id: String(i + j + 1),
        render_data: { label, visited_label: label, style: 1 },
        action: {
          type: 2,
          permission: { type: 2 },
          data: command,
          enter: !group,
          unsupport_tips: '请手动发送 ' + command,
        },
      })),
    });
  }
  return { msg_type: 2, markdown: { content }, ...(rows.length && { keyboard: { content: { rows } } }) };
}

const base = 'https://api.bot.qq.com';
const richErrors = new Set([
  22006, 304036, 304061, 305007, 340069, 40034011, 40034029, 40034106, 40034108, 40034109, 40034124,
  40034127,
]);
export class QQ {
  config: Config;
  http: typeof fetch;
  private token?: { value: string; until: number };
  private refreshing?: Promise<string>;
  constructor(config: Config, http = fetch) {
    this.config = config;
    this.http = http;
  }

  private async refresh() {
    const res = await this.http(base + '/app/getAppAccessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(6000),
      redirect: 'error',
      body: JSON.stringify({ appId: this.config.QQ_APP_ID, clientSecret: this.config.QQ_APP_SECRET }),
    });
    if (!res.ok) throw new Error('QQ token');
    const data = z
      .object({ access_token: z.string().min(1), expires_in: z.coerce.number().positive() })
      .parse(await res.json());
    this.token = { value: data.access_token, until: Date.now() + (data.expires_in - 50) * 1000 };
    return this.token.value;
  }

  private async access() {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    this.refreshing ??= this.refresh().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  async gateway() {
    const value = await this.access();
    const token = 'QQBot ' + value;
    const response = await this.http(base + '/gateway', {
      method: 'GET',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(6000),
      redirect: 'error',
    });
    if (response.status === 401 && this.token?.value === value) this.token = undefined;
    if (!response.ok) throw new Error('QQ gateway');
    const { url } = z.object({ url: z.url() }).parse(await response.json());
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'wss:' || endpoint.username || endpoint.password)
      throw new Error('Invalid QQ gateway URL');
    return { url: endpoint.href, token };
  }

  async send(m: Message, reply: Reply, seq = 1) {
    await this.deliver(m, { msg_id: m.id, msg_seq: seq }, reply);
  }

  push(group: string, reply: Reply) {
    return this.deliver({ group }, undefined, reply);
  }

  private async deliver(
    m: { group?: string; user?: string },
    passive: { msg_id: string; msg_seq: number } | undefined,
    reply: Reply,
  ): Promise<Delivery> {
    const endpoint = m.group ? 'groups/' + m.group : 'users/' + m.user;
    let format: Format =
      this.config.QQ_KEYBOARD === 'true' && reply.buttons?.length ? 'keyboard' : 'inline';
    let renewed = false;
    for (;;) {
      const token = await this.access();
      const body = render(reply, !!m.group, format);
      const res = await this.http(`${base}/v2/${endpoint}/messages`, {
        method: 'POST',
        signal: AbortSignal.timeout(6000),
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'QQBot ' + token },
        body: JSON.stringify({ ...body, ...passive }),
      });
      if (res.status === 401 && !renewed) {
        if (this.token?.value === token) this.token = undefined;
        renewed = true;
        continue;
      }
      const data = (await res.json()) as { id?: string; code?: number };
      if (res.ok && data.id && !data.code) return 'sent';
      if (!passive) {
        if (Number(data.code) === 40034101) return 'removed';
        if (Number(data.code) === 40034105 || res.status === 403) return 'denied';
        if (Number(data.code) === 40034100 || res.status === 429) return 'limited';
      }
      if (body.msg_type === 2 && richErrors.has(Number(data.code))) {
        format = format === 'keyboard' ? 'inline' : 'text';
        continue;
      }
      console.warn('QQ 回复失败', res.status, Number(data.code));
      throw new Error('QQ send');
    }
  }
}
