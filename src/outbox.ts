import { eligible } from './broadcast.ts';
import type { Groups } from './groups.ts';
import type { QQ, Reply } from './qq.ts';
import type { Store } from './store.ts';

type Job = {
  invitation?: string;
  group: string;
  roomId: string;
  version: number;
  reply: Reply;
  due: number;
  expires: number;
  attempts: number;
};
export type Delivery = 'sent' | 'denied' | 'removed' | 'limited';

export class Outbox {
  private groups: Groups;
  private db: Store;
  private qq: QQ;
  private busy = false;
  constructor(groups: Groups, qq: QQ) {
    this.groups = groups;
    this.db = groups.store;
    this.qq = qq;
  }

  enqueue(group: string, roomId: string, version: number, reply: Reply) {
    const now = Date.now();
    const key = 'push:' + this.db.hash(group);
    const job: Job = { group, roomId, version, reply, attempts: 0, due: now, expires: now + 120000 };
    this.db.set(key, job, job.expires);
  }

  invitationKey(group: string, id: string) {
    return 'push:invite:' + this.db.hash(group + ':' + id);
  }

  invite(group: string, roomId: string, code: string, reply: Reply, expires: number) {
    const job: Job = {
      group,
      roomId,
      invitation: code,
      version: 0,
      reply,
      attempts: 0,
      due: 0,
      expires,
    };
    this.db.set(this.invitationKey(group, roomId), job, expires);
  }

  private async deliverInvitation(key: string, job: Job) {
    const group = this.groups.get(job.group);
    if (!eligible(group)) {
      this.db.delete(key);
      return;
    }
    if (!this.reserve(job.group, 2, Date.now())) return;
    // An unacknowledged proactive POST may already have reached QQ. Never replay a card on timeout.
    this.db.delete(key);
    const result = await this.qq.push(job.group, job.reply).catch(() => 'failed');
    if (result === 'removed') this.groups.remove(job.group);
    if (this.db.get('ended:' + this.db.hash(job.roomId))) return;
    if (result === 'limited' && ++job.attempts < 3) {
      this.db.set(key, { ...job, due: Date.now() + 30000 }, job.expires);
    }
    const latest = this.groups.get(job.group);
    if (result !== 'sent' || !latest || !eligible(latest) || !job.invitation) return;
    latest.invite = { roomId: job.roomId, code: job.invitation, until: Date.now() + 60000 };
    this.groups.save(latest);
    const echo = await this.qq.push(job.group, { text: '吃什么' }).catch(() => 'failed');
    if (echo === 'removed') this.groups.remove(job.group);
  }

  // Persist rolling quotas so restarting does not reset them.
  private reserve(group: string, n: number, now: number) {
    const hash = this.db.hash(group);
    const minute = (key: string) => (this.db.get<number[]>(key) ?? []).filter((t) => t > now - 60000);
    const global = minute('limit:bot');
    const local = minute('limit:' + hash);
    const dayKey = 'daily:' + hash;
    const day = (this.db.get<number[]>(dayKey) ?? []).filter((t) => t > now - 86400000);
    if (global.length + n > 30 || local.length + n > 20 || day.length + n > 1000) return false;
    for (let i = 0; i < n; i++) {
      global.push(now);
      local.push(now);
      day.push(now);
    }
    this.db.set('limit:bot', global, now + 60000);
    this.db.set('limit:' + hash, local, now + 60000);
    this.db.set(dayKey, day, now + 86400000);
    return true;
  }

  async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const [key, job] of this.db.entries<Job>('push:')) {
        const now = Date.now();
        // Another request can replace a queued card while an earlier group is being sent.
        const active = this.db.get<Job>(key);
        if (
          !active ||
          active.roomId !== job.roomId ||
          active.version !== job.version ||
          active.due > now ||
          active.expires <= now
        )
          continue;
        if (job.invitation) {
          await this.deliverInvitation(key, job);
          continue;
        }
        const g = this.groups.get(job.group);
        if (!g || g.muted || g.binding?.roomId !== job.roomId || g.binding.version >= job.version) {
          this.db.delete(key);
          continue;
        }
        if (!this.reserve(g.id, 1, now)) continue;
        const result = await this.qq.push(g.id, job.reply).catch(() => 'failed' as const);
        if (result === 'removed') this.groups.remove(g.id);
        const current = this.db.get<Job>(key);
        if (current?.roomId !== job.roomId || current.version !== job.version) continue;
        if (result === 'sent' || result === 'denied') {
          const latest = this.groups.get(g.id);
          if (latest?.binding?.roomId === job.roomId) {
            latest.binding.version = Math.max(latest.binding.version, job.version);
            this.groups.save(latest);
          }
        }
        if ((result === 'failed' || result === 'limited') && ++job.attempts < 3) {
          job.due = Date.now() + (result === 'limited' ? 30000 : 2000 * job.attempts);
          this.db.set(key, job, job.expires);
        } else this.db.delete(key);
      }
    } finally {
      this.busy = false;
    }
  }
}
