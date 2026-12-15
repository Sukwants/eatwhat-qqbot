import { Broadcasts } from './broadcast.ts';
import type { Bot } from './bot.ts';
import { listen, type Event } from './events.ts';
import { refreshAnnouncement } from './inbox.ts';
import { Outbox } from './outbox.ts';
import { card } from './rooms.ts';
import { SiteError } from './site.ts';

// A card is pushed as soon as either timer elapses: the quiet period restarts on
// every site event, the interval restarts on every push. Draws push immediately.
export const EVENT_DELAY_MS = 1500;
export const PUSH_INTERVAL_MS = 5000;
const RETRY_DELAY_MS = 5000;

type Pending = {
  id: string;
  version: number;
  changed: number;
  since: number;
  draw: boolean;
  retry?: number;
};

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

  private key(id: string) {
    return 'sync:' + this.bot.store.hash(id);
  }

  private pushedKey(id: string) {
    return 'pushed:' + this.bot.store.hash(id);
  }

  // Expiring exactly with the interval leaves at most one short-lived row per room.
  private markPushed(id: string) {
    const at = Date.now();
    this.bot.store.set(this.pushedKey(id), at, at + PUSH_INTERVAL_MS);
  }

  private lastPush(id: string) {
    return this.bot.store.get<number>(this.pushedKey(id));
  }

  // Whichever timer elapses first releases the card, so a steady stream of events
  // still pushes once per interval instead of starving.
  private due(job: Pending) {
    const quiet = job.draw ? job.changed : job.changed + EVENT_DELAY_MS;
    return Math.max(Math.min(quiet, job.since + PUSH_INTERVAL_MS), job.retry ?? 0);
  }

  private schedule(id: string, version: number, draw: boolean) {
    const db = this.bot.store;
    const key = this.key(id);
    const prior = db.get<Pending>(key);
    if (prior && prior.version >= version) return;
    const now = Date.now();
    db.set(
      key,
      {
        id,
        version,
        changed: now,
        // A new job restarts the interval clock from the last push.
        since: prior ? prior.since : (this.lastPush(id) ?? now),
        // A pending draw stays immediate even if a later change coalesces into it.
        draw: draw || Boolean(prior?.draw),
      },
      Number.MAX_SAFE_INTEGER,
    );
  }

  receive(event: Event) {
    const groups = this.bot.groups;
    if (event.type === 'reset') {
      for (const g of groups.all()) if (g.binding) this.schedule(g.binding.roomId, 0, false);
      return;
    }
    this.broadcasts.receive(event);
    if (event.type === 'room.broadcast') return;
    const draw = event.type !== 'room.updated';
    let scheduled = false;
    for (const g of groups.all()) {
      const b = g.binding;
      if (!b || (b.roomId !== event.roomId && b.roomId !== event.code)) continue;
      if (event.type === 'room.closed') {
        delete g.binding;
        groups.save(g);
      } else if (!scheduled && event.version > b.version) {
        this.schedule(event.roomId, event.version, draw);
        scheduled = true;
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
    let pushed = false;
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
          } else {
            this.outbox.enqueue(g.id, b.roomId, room.version, reply);
            pushed = true;
          }
        }
      });
    }
    if (pushed) this.markPushed(job.id);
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
        if (this.due(job) > Date.now()) continue;
        try {
          await this.refresh(key, job);
        } catch {
          if (db.get<Pending>(key)?.version === job.version)
            db.set(key, { ...job, retry: Date.now() + RETRY_DELAY_MS }, Number.MAX_SAFE_INTEGER);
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
