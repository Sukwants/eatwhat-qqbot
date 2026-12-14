import { Bot } from './bot.ts';
import { ConfigSchema } from './config.ts';
import { Llm } from './llm.ts';
import { GroupMemory } from './memory.ts';
import { QQ } from './qq.ts';
import { startBot } from './runtime.ts';
import { Site } from './site.ts';
import { Store } from './store.ts';

const config = ConfigSchema.safeParse(process.env);
if (!config.success) {
  console.error(
    '请检查 .env 配置',
    config.error.issues.map((i) => i.path.join('.') || i.message),
  );
  process.exit(1);
}
const c = config.data;
const store = new Store(c);
const memory =
  c.LLM_BASE_URL && c.LLM_MODEL && c.LLM_MEMORY === 'true'
    ? new GroupMemory(store, { batchSize: c.LLM_MEMORY_BATCH })
    : undefined;
const llm = c.LLM_BASE_URL && c.LLM_MODEL ? new Llm(c, fetch, Date.now, memory) : undefined;
const bot = new Bot(store, new Site(c), new QQ(c), llm);
const stop = startBot(bot);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, stop);
}
