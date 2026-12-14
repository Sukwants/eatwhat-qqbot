import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptFrame, listen } from '../src/events.ts';
import { fixture } from './fixture.ts';

test('持久化事件游标，回滚未保存任务，支持跨块、心跳、重复事件和重连标头', async () => {
  const f = fixture('http://127.0.0.1:3200');
  const evt = {
    type: 'room.updated',
    code: 'AB23',
    roomId: 'AB23:t',
    version: 2,
    createdAt: Date.now(),
  };
  const frame = 'id: 8\nevent: room.updated\ndata: ' + JSON.stringify(evt);
  assert.throws(() =>
    acceptFrame(f.store, frame, () => {
      throw Error('abort');
    }),
  );
  assert.equal(f.store.get('cursor'), undefined);
  acceptFrame(f.store, 'id: 7\nevent: reset\ndata: {}', () => {});
  const controller = new AbortController();
  const received: unknown[] = [];
  let request: Request | undefined;
  f.bot.site.http = async (url, init) => {
    request = new Request(url, init);
    return new Response(
      new ReadableStream({
        start(s) {
          for (const part of [
            ': beat\r\n\r',
            '\n' + frame.slice(0, 10),
            frame.slice(10) + '\n\n' + frame + '\n\n',
          ])
            s.enqueue(new TextEncoder().encode(part));
          s.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  await listen(
    f.bot.site,
    f.store,
    (e) => {
      received.push(e);
      controller.abort();
    },
    AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]),
  );
  assert.equal(request!.url, 'http://127.0.0.1:3200/api/bot/v1/events');
  assert.equal(request!.headers.get('Last-Event-ID'), '7');
  assert.deepEqual(received, [evt]);
  assert.equal(f.store.get('cursor'), 8);
});
