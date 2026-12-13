import type { Bot } from './bot.ts';
import type { Message, Reply } from './qq.ts';

type Job = { message: Message; expiry: number; reply?: Reply; attempts: number };

// Persist before advancing the gateway sequence. Cache the actual reply so a send retry never redraws.
export class Inbox {
  bot: Bot;
  active = new Set<string>();
  constructor(bot: Bot) {
    this.bot = bot;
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
    const job = db.get<Job>(k);
    if (!job) return;
    job.reply ??= await this.bot.handle(job.message, key);
    job.attempts++;
    db.set(k, job, job.expiry);
    try {
      await this.bot.qq.send(job.message, job.reply);
    } catch {
      if (job.attempts < 3) {
        setTimeout(() => this.run(key), job.attempts * 2000).unref();
        return;
      }
      console.error('QQ 消息连续发送失败，已停止重试');
    }
    db.delete(k);
  }
}
