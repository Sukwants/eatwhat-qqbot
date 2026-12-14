import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { codePattern, type Site } from './site.ts';
import type { Store } from './store.ts';

const update = z.object({
  type: z.enum([
    'room.updated',
    'room.group_drawn',
    'room.restaurant_drawn',
    'room.closed',
    'room.broadcast',
  ]),
  code: z.string().regex(codePattern),
  roomId: z.string().min(1).max(128),
  version: z.int().nonnegative(),
  createdAt: z.int().nonnegative(),
});
export type RoomEvent = z.infer<typeof update>;
export type Event = RoomEvent | { type: 'reset' };

// Our endpoint emits one JSON data line per frame. Store work and cursor atomically.
export function acceptFrame(db: Store, frame: string, receive: (event: Event) => void) {
  if (frame.startsWith(':')) return;
  const raw = /^id: *(\d+)$/m.exec(frame)?.[1];
  const event = /^event: *(\S+)$/m.exec(frame)?.[1];
  const data = /^data: *(.*)$/m.exec(frame)?.[1];
  if (!raw || !event || !data || !Number.isSafeInteger(Number(raw))) throw new Error('Invalid event');
  const id = Number(raw);
  if (event !== 'reset' && id <= (db.get<number>('cursor') ?? -1)) return;
  const value: Event = event === 'reset' ? { type: 'reset' } : update.parse(JSON.parse(data));
  if (value.type !== event) throw new Error('Mismatched event');
  db.transaction(() => {
    receive(value);
    db.set('cursor', id, Number.MAX_SAFE_INTEGER);
  });
}

export async function listen(
  site: Site,
  db: Store,
  receive: (event: Event) => void,
  signal: AbortSignal,
) {
  let wait = 1000;
  while (!signal.aborted) {
    const controller = new AbortController();
    const timeout = () => setTimeout(() => controller.abort(), 45000);
    let timer = timeout();
    try {
      const stream = await site.events(
        db.get<number>('cursor'),
        AbortSignal.any([signal, controller.signal]),
      );
      const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
      let pending = '';
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          clearTimeout(timer);
          timer = timeout();
          pending += value;
          let end;
          while ((end = /\r?\n\r?\n/.exec(pending))) {
            acceptFrame(db, pending.slice(0, end.index).replaceAll('\r', ''), receive);
            pending = pending.slice(end.index + end[0].length);
            wait = 1000;
          }
          if (pending.length > 65536) throw new Error('Oversized event');
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch {
      if (!signal.aborted && wait === 1000) console.warn('网站事件流中断，正在重连');
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    if (signal.aborted) break;
    await delay(wait, undefined, { signal }).catch(() => {});
    wait = Math.min(wait * 2, 30000);
  }
}
