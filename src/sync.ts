import { Broadcasts } from './broadcast.ts';
import type { Bot } from './bot.ts';
import { listen, type Event } from './events.ts';
import { refreshAnnouncement, ROOM_CARD_DELAY_MS } from './inbox.ts';
import { Outbox } from './outbox.ts';
import { card } from './rooms.ts';
import { SiteError } from './site.ts';

type Pending = { id: string; due: number; version: number };

export class RoomSync {
  bot: Bot;
  outbox: Outbox;
  broadcasts: Broadcasts;
  private running = false;
  private controller = new AbortController();
  constructor(bot: Bot) {
    this.bot = bot;
    this.outbox = new Outbox(bot.groups, bot.qq);
    this.broadcasts = new Broadcasts(bot.groups, bot.site, this.outbox);
  }

  private schedule(id: string, version: number, delay: number) {
    const db = this.bot.store;
    const key = 'sync:' + db.hash(id);
    const prior = db.get<Pending>(key);
    if (prior && prior.version >= version) return;
    db.set(key, { id, version, due: Date.now() + delay }, Number.MAX_SAFE_INTEGER);
  }

  receive(event: Event) {
    const groups = this.bot.groups;
    if (event.type === 'reset') {
      for (const g of groups.all()) if (g.binding) this.schedule(g.binding.roomId, 0, 0);
      return;
    }
    this.broadcasts.receive(event);
    if (event.type === 'room.broadcast') return;
    for (const g of groups.all()) {
      const b = g.binding;
      if (!b || (b.roomId !== event.roomId && b.roomId !== event.code)) continue;
      if (event.type === 'room.closed') {
        delete g.binding;
        groups.save(g);
      } else if (event.version > b.version) {
        this.schedule(event.roomId, event.version, event.type === 'room.updated' ? ROOM_CARD_DELAY_MS : 0);
      }
    }
  }

  private async refresh(key: string, job: Pending) {
    const { site, store, groups } = this.bot;
    const room = await site.snapshot(job.id).catch((e) => {
      if (e instanceof SiteError && ['ROOM_CLOSED', 'ROOM_NOT_FOUND'].includes(e.message)) return;
      throw e;
    });
    const current = () =>
      !this.controller.signal.aborted && store.get<Pending>(key)?.version === job.version;
    if (!current()) return;
    for (const entry of groups.all()) {
      if (!entry.binding || (entry.binding.roomId !== job.id && entry.binding.roomId !== room?.code))
        continue;
      await this.bot.withGroup(entry.id, async () => {
        if (!current()) return;
        const g = groups.get(entry.id);
        const b = g?.binding;
        if (!g || !b || (b.roomId !== job.id && b.roomId !== room?.code)) return;
        if (room && b.version > room.version) return;
        if (!room || room.status === 'closed' || groups.present(g, room) === false) {
          delete g.binding;
          groups.save(g);
          return;
        }
        if (b.roomId === b.code && room.roomId) {
          b.roomId = room.roomId;
          groups.save(g);
        }
        if (room.version > b.version && !g.muted) {
          const reply = card(room, site.config.SITE_ORIGIN);
          if (refreshAnnouncement(store, g.id, reply)) {
            b.version = room.version;
            groups.save(g);
          } else this.outbox.enqueue(g.id, b.roomId, room.version, reply);
        }
      });
    }
    if (current()) store.delete(key);
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.broadcasts.tick();
      const db = this.bot.store;
      for (const [key, job] of db.entries<Pending>('sync:')) {
        if (this.controller.signal.aborted) break;
        if (job.due > Date.now()) continue;
        try {
          await this.refresh(key, job);
        } catch {
          if (db.get<Pending>(key)?.version === job.version)
            db.set(key, { ...job, due: Date.now() + 5000 }, Number.MAX_SAFE_INTEGER);
        }
      }
    } finally {
      this.running = false;
    }
  }

  start() {
    const signal = this.controller.signal;
    const reconcile = async () => {
      await this.bot.groups.migrate(this.bot.site);
      if (!signal.aborted) this.receive({ type: 'reset' });
    };
    const warn = () => console.warn('群聊同步任务失败');
    void reconcile().catch(warn);
    void listen(this.bot.site, this.bot.store, (e) => this.receive(e), signal).catch(warn);
    const maintenance = setInterval(() => void reconcile().catch(warn), 300000);
    const poll = setInterval(() => {
      void this.tick().catch(warn);
      void this.outbox.drain().catch(warn);
    }, 250);
    return () => {
      this.controller.abort();
      clearInterval(maintenance);
      clearInterval(poll);
    };
  }
}
