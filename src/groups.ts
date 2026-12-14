import type { Grant, Room, Site } from './site.ts';
import type { Store } from './store.ts';

type Alias = { user: string; state: string };
export type Binding = { code: string; roomId: string; version: number };
export type Group = {
  id: string;
  users: Alias[];
  binding?: Binding;
  broadcast: boolean;
  muted?: boolean;
  invite?: { code: string; roomId: string; until: number };
};

export class Groups {
  store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  private key(group: string) {
    return 'channel:' + this.store.hash(group);
  }
  get(group: string) {
    return this.store.get<Group>(this.key(group));
  }
  save(g: Group) {
    this.store.set(this.key(g.id), g, Number.MAX_SAFE_INTEGER);
  }
  all() {
    return this.store.entries<Group>('channel:').map(([, g]) => g);
  }

  register(id: string) {
    const known = this.get(id);
    if (known) return known;
    const legacy = 'active-room:' + this.store.hash(id);
    const code = this.store.get<string>(legacy);
    const g: Group = { id, users: [], broadcast: true };
    if (code) g.binding = { code, roomId: code, version: 0 };
    this.save(g);
    this.store.delete(legacy);
    return g;
  }

  event(id: string, event: string, member?: string, union?: string) {
    if (event === 'GROUP_DEL_ROBOT') return this.remove(id);
    const g = this.register(id);
    if (event === 'GROUP_MSG_REJECT' || event === 'GROUP_MSG_RECEIVE') {
      g.muted = event === 'GROUP_MSG_REJECT';
      if (g.muted) delete g.invite;
      this.save(g);
    }
    // Record only a verified identity, never ordinary chat text.
    if (member) {
      const alias =
        (union && this.store.get<Alias>('union:' + union)) ||
        this.store.get<Alias>('group:' + id + ':' + member);
      if (alias && this.grant(alias)) this.remember(id, alias);
    }
  }

  remove(id: string) {
    this.store.delete(this.key(id));
    this.store.delete('active-room:' + this.store.hash(id));
    for (const [key] of this.store.entries('group:' + id + ':')) this.store.delete(key);
  }

  remember(group: string, alias: Alias) {
    const g = this.register(group);
    if (g.users.some((u) => u.user === alias.user && u.state === alias.state)) return;
    g.users = g.users.filter((u) => u.user !== alias.user && this.grant(u));
    g.users.push(alias);
    this.save(g);
  }

  private grant(alias: Alias) {
    const grant = this.store.get<Grant>('token:' + alias.user);
    return grant?.state === alias.state ? grant : undefined;
  }

  // A missing identity on an old token is unknown, not evidence that everybody left.
  present(g: Group, room: Room) {
    const members = new Set(room.members.map((m) => m.userId));
    if (members.has(undefined)) return undefined;
    let unknown = false;
    for (const u of g.users) {
      const grant = this.grant(u);
      if (!grant) continue;
      if (!grant.userId) unknown = true;
      else if (members.has(grant.userId)) return true;
    }
    return unknown ? undefined : false;
  }

  async migrate(site: Site) {
    for (const [key, alias] of this.store.entries<Alias>('group:')) {
      if (this.grant(alias)) this.remember(key.split(':')[1], alias);
    }
    for (const [key, grant] of this.store.entries<Grant>('token:')) {
      if (grant.userId) continue;
      try {
        const userId = await site.me(grant.accessToken);
        if (this.store.get<Grant>(key)?.state === grant.state)
          this.store.set(key, { ...grant, userId }, Date.parse(grant.expiresAt));
      } catch (err) {
        if (
          err instanceof Error &&
          err.message === 'TOKEN_INVALID' &&
          this.store.get<Grant>(key)?.state === grant.state
        )
          this.store.delete(key);
      }
    }
  }
}
