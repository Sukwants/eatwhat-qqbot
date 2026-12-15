import type { Store } from './store.ts';
import type { Bot } from './bot.ts';
import type { Message, Reply } from './qq.ts';

export const ROOM_CARD_DELAY_MS = 5000;

type Job = { message: Message; expiry: number; reply?: Reply; attempts: number; due?: number };

// A web update may arrive between the echo and the scheduled first card.
export function refreshAnnouncement(db: Store, group: string, reply: Reply) {
  const first = db.get<string>('announcement:' + db.hash(group));
  if (!first) return false;
  const job = db.get<Job>('job:' + first);
  if (job?.reply?.groupRoom !== 'created' || job.reply.link?.[1] !== reply.link?.[1]) return false;
  job.reply = { ...reply, groupRoom: 'created' };
  db.set('job:' + first, job, job.expiry);
  return true;
}

// Persist before advancing the gateway sequence. Cache the actual reply so a send retry never redraws.
export class Inbox {
  bot: Bot;
  active = new Set<string>();
  private timers = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  constructor(bot: Bot) {
    this.bot = bot;
  }

  stop() {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private schedule(key: string, delay: number) {
    if (this.stopped) return;
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        this.run(key);
      }, delay).unref(),
    );
  }

  receive(m: Message) {
    const db = this.bot.store;
    const key = db.hash(JSON.stringify([m.group ?? '', m.user, m.id]));
    if (db.get('seen:' + key)) return;
    const expiry = Date.now() + 300000;
    db.transaction(() => {
      db.set('seen:' + key, true, Date.now() + 86400000);
      db.set('job:' + key, { message: m, expiry, attempts: 0 }, expiry);
    });
    this.run(key);
  }
  resume() {
    this.bot.store.prune();
    const rows = this.bot.store.db.prepare("SELECT k FROM kv WHERE k GLOB 'job:*' ORDER BY rowid").all();
    for (const row of rows) this.run(String(row.k).slice(4));
  }
  run(key: string) {
    if (this.active.has(key)) return;
    this.active.add(key);
    setImmediate(() =>
      this.process(key)
        .catch(() => console.error('处理任务失败'))
        .finally(() => this.active.delete(key)),
    );
  }
  async process(key: string) {
    const db = this.bot.store;
    const k = 'job:' + key;
    const pending = db.get<Job>(k);
    if (!pending) return;
    return this.bot.ordered(pending.message, () => this.deliver(key));
  }

  private async deliver(key: string) {
    const db = this.bot.store;
    const k = 'job:' + key;
    // A second member may have superseded the timer while it waited in the group queue.
    const job = db.get<Job>(k);
    if (!job || this.stopped) return;
    const m = job.message;
    const slot = m.group && 'announcement:' + db.hash(m.group);
    if (!job.reply) {
      job.reply = await this.bot.dispatch(m, key);
      if (slot && job.reply.groupRoom) {
        const first = db.get<string>(slot);
        if (first && first !== key) {
          const waiting = db.get<Job>('job:' + first);
          if (waiting && job.reply.groupRoom === 'existing' && waiting.message.user === m.user) {
            db.delete(k);
            return;
          }
          clearTimeout(this.timers.get(first));
          this.timers.delete(first);
          db.transaction(() => {
            db.delete('job:' + first);
            db.delete(slot);
            db.set(k, job, job.expiry);
          });
        }
        if (m.text === '吃什么' && job.reply.groupRoom === 'created') {
          job.due = Date.now() + ROOM_CARD_DELAY_MS;
          db.transaction(() => {
            db.set(slot, key, job.expiry);
            db.set(k, job, job.expiry);
          });
          try {
            await this.bot.qq.send(m, { text: '吃什么' });
            job.due = Date.now() + ROOM_CARD_DELAY_MS;
            db.set(k, job, job.expiry);
          } catch {
            // Still deliver the room if the echo failed.
            job.due = Date.now();
          }
        }
      }
    }
    if (job.due && job.due > Date.now()) {
      this.schedule(key, job.due - Date.now());
      return;
    }
    if (slot && job.due && db.get(slot) === key) {
      db.delete(slot);
      const current = this.bot.groups.get(m.group!)?.binding;
      if (
        !current ||
        job.reply.link?.[1] !== this.bot.site.config.SITE_ORIGIN + '/room/' + current.code
      ) {
        db.delete(k);
        return;
      }
    }
    job.attempts++;
    db.set(k, job, job.expiry);
    try {
      await this.bot.qq.send(m, job.reply, job.due ? 2 : 1);
    } catch {
      if (job.attempts < 3) {
        this.schedule(key, job.attempts * 2000);
        return;
      }
      console.error('QQ 消息连续发送失败，已停止重试');
    }
    db.delete(k);
  }
}
