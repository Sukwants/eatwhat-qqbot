import { z } from 'zod';

const key = z.string().regex(/^[a-f0-9]{64}$/);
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
  })
  .refine((c) => c.SITE_SHARED_SECRET !== c.BOT_STORAGE_KEY, '本地密钥与共享密钥必须不同');

export type Config = z.infer<typeof ConfigSchema>;
