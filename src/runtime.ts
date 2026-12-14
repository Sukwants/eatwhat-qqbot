import type { Bot } from './bot.ts';
import { Gateway, type GatewayOptions } from './gateway.ts';
import { RoomSync } from './sync.ts';
import { Inbox } from './inbox.ts';

export function startBot(bot: Bot, options?: GatewayOptions) {
  const inbox = new Inbox(bot);
  const stopSync = new RoomSync(bot).start();
  const gateway = new Gateway(bot.qq, (message) => inbox.receive(message), {
    ...options,
    onGroup: (group, event, member, union) => bot.groups.event(group, event, member, union),
    allowGroupChat: Boolean(bot.llm) && (options?.allowGroupChat ?? true),
  });
  inbox.resume();
  gateway.start();

  const poller = setInterval(() => {
    void bot.auth.pollPending().catch(() => console.error('授权轮询任务失败'));
  }, 3000);
  const cleanup = setInterval(() => bot.store.prune(), 600000);

  return function stop() {
    stopSync();
    inbox.stop();
    clearInterval(poller);
    clearInterval(cleanup);
    gateway.stop();
  };
}
