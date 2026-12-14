import type { RoomEvent } from './events.ts';
import type { Groups, Group } from './groups.ts';
import type { Outbox } from './outbox.ts';
import { card } from './rooms.ts';
import { SiteError, type Site } from './site.ts';

type Batch = { roomId: string; targets: string[]; expires: number; due: number };

export function eligible(g?: Group) {
  return !!g && !g.binding && !g.muted && g.broadcast;
}

export class Broadcasts {
  private groups: Groups;
  private site: Site;
  private outbox: Outbox;
  constructor(groups: Groups, site: Site, outbox: Outbox) {
    this.groups = groups;
    this.site = site;
    this.outbox = outbox;
  }

  receive(event: RoomEvent) {
    const db = this.groups.store;
    const key = 'broadcast:' + db.hash(event.roomId);
    if (event.type === 'room.closed' || event.type === 'room.restaurant_drawn') {
      db.delete(key);
      // In-flight card requests must not make a finished room joinable again.
      db.set('ended:' + db.hash(event.roomId), true, Date.now() + 300000);
      for (const g of this.groups.all()) {
        if (g.invite?.roomId === event.roomId) {
          delete g.invite;
          this.groups.save(g);
        }
        db.delete(this.outbox.invitationKey(g.id, event.roomId));
      }
      return;
    }
    if (event.type !== 'room.broadcast') return;
    const expires = event.createdAt + 5 * 60000;
    if (expires <= Date.now() || db.get('seen:' + key)) return;
    // Website emits once per lifecycle. Keep duplicate protection beyond its 24h replay horizon.
    db.set('seen:' + key, true, Date.now() + 48 * 3600000);
    const targets = this.groups
      .all()
      .filter(eligible)
      .map((g) => g.id);
    if (targets.length) db.set(key, { roomId: event.roomId, targets, expires, due: 0 }, expires);
  }

  async tick() {
    const db = this.groups.store;
    for (const [key, batch] of db.entries<Batch>('broadcast:')) {
      if (batch.due > Date.now()) continue;
      try {
        const room = await this.site.snapshot(batch.roomId);
        if (!db.get(key)) continue;
        db.transaction(() => {
          if (room.status === 'open') {
            const reply = card(room, this.site.config.SITE_ORIGIN);
            for (const id of batch.targets) {
              if (eligible(this.groups.get(id)))
                this.outbox.invite(id, batch.roomId, room.code, reply, batch.expires);
            }
          }
          db.delete(key);
        });
      } catch (e) {
        if (e instanceof SiteError && ['ROOM_NOT_FOUND', 'ROOM_CLOSED'].includes(e.message))
          db.delete(key);
        else if (db.get(key)) db.set(key, { ...batch, due: Date.now() + 5000 }, batch.expires);
      }
    }
  }
}
