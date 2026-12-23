import type { Button, Reply } from './qq.ts';
import { codePattern, type Room, type Site } from './site.ts';

export const help: Reply = {
  text: [
    '今天吃什么 · 群里用斜杠命令请先 @机器人',
    '群里发「吃什么」开房或加入并就绪，已加入则查看房间。无响应时请 @机器人 再发。',
    '私聊 /login 绑定网站账号，/web 获取免密登录链接，/status 查看绑定，/logout 解除。',
    '未自动关联时，群里发 /link 领码，5 分钟内私聊发 /link 关联码。',
    '/room 创建，/room ABCD 分享或刷新，/join ABCD 加入并就绪。',
    '/ready ABCD 或 /unready ABCD（非房主会退出）。',
    '/area ABCD 查看和修改参与范围，/prefs 查看网站设置说明。',
    '房主用 /draw ABCD 逐步抽大区和饭店，也可 /redraw ABCD 或 /redrawarea ABCD。',
    '/broadcast 查看摇人广播，群管理员可用 /broadcast on 或 off。',
    '请把 ABCD 换成实际房间号。',
  ].join('\n'),
  buttons: [
    ['创建房间', '/room'],
    ['本轮条件', '/prefs'],
  ],
};

// Keep site-provided text on one line and neutralize QQ tags and Markdown.
function clean(value: string, limit = 24) {
  const s = value
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .replace(/[<>\[\]@#*_~|`\\!&()]/g, '·')
    .replaceAll('.', '．')
    .trim();
  return Array.from(s).length > limit ? Array.from(s).slice(0, limit).join('') + '…' : s;
}
function groupName(r: Room, id: string) {
  return clean(r.groups.find((g) => g.id === id)!.name);
}

// Approximate QQ's variable-width text in half-em units without relying on tabs.
function padColumn(values: string[]) {
  const widths = values.map((value) =>
    Array.from(value.replace(/\p{Mark}/gu, '')).reduce((sum, char) => sum + (char <= '\x7f' ? 1 : 2), 0),
  );
  const max = Math.max(...widths);
  return values.map((value, i) => {
    const gap = max - widths[i];
    return value + '　'.repeat(Math.floor(gap / 2)) + (gap % 2 ? '\u2002' : '');
  });
}

export function card(r: Room, origin: string): Reply {
  const { code, drawState: d, members, resultRestaurant: result } = r;
  const locked = d.lockedGroupId;
  const closed = r.status === 'closed';
  const ready = members.filter((m) => m.ready).length;
  const phase = closed ? '已关闭' : result ? '已开奖' : locked ? '已选大区' : '等待就绪';
  const lines = [
    `今天吃什么 · ${code} · ${phase}`,
    `就绪 ${ready}/${members.length}　候选 ${r.remainingCount}/${r.totalCount}` +
      (r.drawCount ? `　已抽 ${r.drawCount} 次` : ''),
  ];
  const bold: NonNullable<Reply['bold']> = [{ line: 0 }];
  if (locked) {
    const area = '抽中大区　' + groupName(r, locked);
    bold.push({ line: lines.length, length: area.length });
    lines.push(
      area + (d.groupCandidateCount === undefined ? '' : `（${d.groupCandidateCount} 个共同候选）`),
    );
  } else {
    lines.push('大区　' + r.groupIds.map((id) => groupName(r, id)).join('、'));
  }
  if (result) {
    if (d.egg === 'kfc') lines.push('疯狂星期四彩蛋！');
    bold.push({ line: lines.length });
    lines.push(`今天吃　${clean(result.name, 48)} · ${clean(result.zoneName)}`);
    if (r.resultReason) lines.push(clean(r.resultReason, 100));
    if (result.note) lines.push('备注　' + clean(result.note, 64));
    if (d.exhausted) lines.push('本区已抽完，开启新一轮。');
  }
  if (d.relaxNotes.length) lines.push(clean(d.relaxNotes.join('、'), 96));
  const names = padColumn(members.map((m) => clean(m.username, 16)));
  const regions = padColumn(members.map((m) => clean(m.region, 10) || '—'));
  let shown = 0;
  for (const [i, m] of members.entries()) {
    const info = [
      (m.ready ? '✓ ' : '○ ') + names[i],
      regions[i],
      m.blacklistCount && '拉黑 ' + m.blacklistCount,
      m.likes.length && '想吃 ' + clean(m.likes.join('、')),
      m.dislikes.length && '不吃 ' + clean(m.dislikes.join('、')),
      m.noExplore && '只去熟店',
    ].filter(Boolean);
    const line = info.join('　').trimEnd();
    if (lines.join('\n').length + line.length > 720) break;
    lines.push(line);
    shown++;
  }
  if (shown < members.length) lines.push(`另有 ${members.length - shown} 人，详见房间页。`);
  const buttons: Button[] = [];
  if (!closed && !result) {
    buttons.push(['加入并就绪', '/join ' + code], ['就绪', '/ready ' + code]);
    if (!locked) {
      lines.push('满 2 人且全员就绪后自动抽大区');
      buttons.push(['选大区', '/area ' + code], ['抽大区', `/drawarea ${code} v${r.version}`]);
    } else {
      buttons.push(['抽饭店', `/drawplace ${code} v${r.version}`]);
    }
  }
  if (!closed && result) {
    buttons.push(['换一家', `/redraw ${code} v${r.version}`]);
  }
  if (!closed && (result || locked)) buttons.push(['重抽大区', `/redrawarea ${code} v${r.version}`]);
  buttons.push(['刷新', '/room ' + code]);
  return {
    text: lines.join('\n'),
    bold,
    buttons,
    compactActions: true,
    link: ['房间详情', origin + '/room/' + code],
  };
}

function areaMenu(r: Room): Reply {
  const editable = r.viewer.canManage && r.status === 'open' && !r.drawState.lockedGroupId;
  const prefix = '/area ' + r.code;
  const lines = ['参与大区域 · ' + r.code + '（✓ 已选）'];
  const buttons: Button[] = [];
  r.groups.forEach((g, i) => {
    const selected = r.groupIds.includes(g.id);
    lines.push(`${i + 1}　${selected ? '✓' : '○'} ${clean(g.name)}`);
    if (editable) {
      const action = selected ? '-' : '+';
      buttons.push([
        action + clean(g.name, 8),
        `${prefix} ${action}${i + 1} v${r.version}`,
        { line: lines.length - 1, label: selected ? '移除' : '选中' },
      ]);
    }
  });
  lines.push(
    editable
      ? `至少保留一项。发送 ${prefix} 1,3 可只选第 1、3 项。`
      : '仅房主或管理员可在抽大区前修改。',
  );
  buttons.push(['查看房间', '/room ' + r.code]);
  return { text: lines.join('\n'), bold: [{ line: 0 }], buttons };
}

function selection(r: Room, input: string) {
  if (!/^(?:[+-][1-9]\d*|[1-9]\d*(?:[,，、][1-9]\d*)*)$/.test(input)) return;
  const relative = /^[+-]/.test(input);
  const ids = input
    .replace(/^[+-]/, '')
    .split(/[,，、]/)
    .map((i) => r.groups[Number(i) - 1]?.id);
  if (ids.some((id) => !id)) return;
  const next = new Set(relative ? r.groupIds : []);
  for (const id of ids) input.startsWith('-') ? next.delete(id) : next.add(id);
  return r.groups.filter((g) => next.has(g.id)).map((g) => g.id);
}

export const roomCommands = new Set([
  '/room',
  '/join',
  '/ready',
  '/unready',
  '/area',
  '/draw',
  '/drawarea',
  '/drawplace',
  '/redraw',
  '/redrawarea',
]);

export async function handleRoom(
  site: Site,
  token: string,
  key: string,
  parts: string[],
  observe?: (room: Room) => void,
): Promise<Reply> {
  const [cmd, raw, ...args] = parts;
  const code = raw?.toUpperCase();
  const show = (r: Room) => {
    observe?.(r);
    return card(r, site.config.SITE_ORIGIN);
  };
  if (cmd === '/room' && !raw)
    return show(await site.room(token, undefined, { key, path: '', body: {} }));
  if (!code || !codePattern.test(code)) return { text: `请输入 4 位房间号，例如 ${cmd} ABCD。` };
  const version = /^v\d+$/.test(args.at(-1) ?? '') ? Number(args.pop()!.slice(1)) : undefined;
  if (args.length > (cmd === '/area' ? 1 : 0)) return help;
  const r = await site.room(token, code);
  if (cmd === '/room' || r.status === 'closed') return show(r);
  const stale = {
    text: `房间已有更新，请发 /room ${code} 查看最新状态。`,
    buttons: [['刷新房间', '/room ' + code]],
  } satisfies Reply;
  if (version !== undefined && r.version !== version) return stale;
  const change = (path: '/join' | '/member' | '/groups' | '/draw', body: object) =>
    site.room(token, code, { key, path, body: { ...body, version: r.version } });
  if (['/join', '/ready', '/unready'].includes(cmd)) {
    if (r.resultRestaurant) return show(r);
    const ready = cmd !== '/unready';
    if (!r.viewer.joined && cmd !== '/join') return { text: `请先发送 /join ${code}。` };
    if (r.viewer.joined && ready && r.viewer.ready) return show(r);
    const updated = await change(r.viewer.joined ? '/member' : '/join', { ready });
    const response = show(updated);
    if (!ready && !updated.viewer.joined) {
      response.text = '已退出房间。\n' + response.text;
      response.bold?.forEach((part) => part.line++);
    }
    return response;
  }
  if (cmd === '/area' && !args.length) return areaMenu(r);
  if (!r.viewer.canManage) return { text: '仅房主或网站管理员可以修改大区或手动抽取。' };
  const started = !!(r.drawState.lockedGroupId || r.resultRestaurant);
  if (cmd === '/area') {
    if (started) return { text: '本轮已经抽取，无法再修改范围。' };
    const groupIds = selection(r, args[0]);
    if (!groupIds?.length) return { text: `请至少选一个有效编号。用 /area ${code} 查看列表。` };
    const updated = await change('/groups', { groupIds });
    if (updated.drawState.lockedGroupId || updated.resultRestaurant) return show(updated);
    observe?.(updated);
    return areaMenu(updated);
  }
  const action =
    cmd === '/draw' ? (r.resultRestaurant ? '查看' : started ? '/drawplace' : '/drawarea') : cmd;
  if (action === '查看') return show(r);
  if (
    (action === '/drawarea' && started) ||
    (action === '/redrawarea' && !started) ||
    (action === '/drawplace' && (!started || r.resultRestaurant)) ||
    (action === '/redraw' && !r.resultRestaurant)
  )
    return stale;
  if (action === '/drawarea' && r.members.length > 1 && r.members.some((m) => !m.ready))
    return { text: `请等全员就绪，成员可发 /ready ${code}。` };
  const stage = action === '/drawarea' || action === '/redrawarea' ? 'group' : 'place';
  return show(await change('/draw', { stage, redraw: action === '/redraw' }));
}
