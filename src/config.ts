import { z } from 'zod';

const key = z.string().regex(/^[a-f0-9]{64}$/);
const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const optionalString = () => z.preprocess(emptyToUndefined, z.string().min(1).optional());
const optionalInt = (min: number, max: number, fallback: number) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).max(max).default(fallback));

export const ConfigSchema = z
  .object({
    QQ_APP_ID: z.string().regex(/^\d+$/),
    QQ_APP_SECRET: z.string().min(1),
    SITE_ORIGIN: z.url().refine((value) => {
      const url = new URL(value);
      return url.protocol === 'https:' && url.origin === value;
    }, '请填写 HTTPS 源地址，末尾不加 /'),
    SITE_API_ORIGIN: z
      .url()
      .refine((value) => {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && url.origin === value;
      }, '请填写 HTTP 或 HTTPS 源地址，末尾不加 /')
      .optional(),
    SITE_SHARED_SECRET: key,
    BOT_STORAGE_KEY: key,
    DB_FILE: z.string().min(1).default('./data/bot.sqlite'),
    QQ_KEYBOARD: z.enum(['true', 'false']).default('false'),
    LLM_BASE_URL: z.preprocess(
      emptyToUndefined,
      z
        .url()
        .refine((value) => {
          const url = new URL(value);
          const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
          const allowedProtocol =
            url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback);
          return allowedProtocol && !url.search && !url.hash && !url.username && !url.password;
        }, '请填写 HTTPS 地址或本机回环 HTTP 地址（如 http://127.0.0.1:4000/v1）')
        .transform((value) => value.replace(/\/+$/, ''))
        .optional(),
    ),
    LLM_API_KEY: optionalString(),
    LLM_MODEL: optionalString(),
    LLM_EMBEDDING_MODEL: optionalString(),
    LLM_SYSTEM_PROMPT: optionalString(),
    LLM_MAX_TOKENS: optionalInt(16, 4096, 512),
    LLM_MAX_CHARS: optionalInt(32, 2000, 300),
    LLM_TIMEOUT_MS: optionalInt(1000, 60000, 25000),
    LLM_USER_LIMIT: optionalInt(1, 100, 5),
    LLM_GROUP_LIMIT: optionalInt(1, 500, 20),
    LLM_WINDOW_SEC: optionalInt(10, 86400, 60),
    LLM_MAX_CONCURRENCY: optionalInt(1, 20, 3),
    LLM_MEMORY: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false')),
    LLM_MEMORY_BATCH: optionalInt(1, 20, 4),
  })
  .refine((c) => c.SITE_SHARED_SECRET !== c.BOT_STORAGE_KEY, '本地密钥与共享密钥必须不同')
  .refine(
    (c) => Boolean(c.LLM_BASE_URL) === Boolean(c.LLM_MODEL),
    'LLM_BASE_URL 与 LLM_MODEL 必须同时配置或同时留空',
  );

export type Config = z.infer<typeof ConfigSchema>;
