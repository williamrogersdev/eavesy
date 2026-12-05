import { z } from 'zod';

const serverEnvSchema = z.object({
  CLERK_SECRET_KEY: z.string().min(1).optional(),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  R2_PUBLIC_URL_BASE: z.string().optional(),
  CF_AI_GATEWAY_BASE_URL: z.string().optional(),
  CF_AIG_TOKEN: z.string().optional(),
});

type ServerEnv = z.infer<typeof serverEnvSchema>;

export const serverEnv: ServerEnv = serverEnvSchema.parse({
  CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  R2_ACCOUNT_ID: process.env.R2_ACCOUNT_ID,
  R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
  R2_BUCKET: process.env.R2_BUCKET,
  R2_PUBLIC_URL_BASE: process.env.R2_PUBLIC_URL_BASE,
  CF_AI_GATEWAY_BASE_URL: process.env.CF_AI_GATEWAY_BASE_URL,
  CF_AIG_TOKEN: process.env.CF_AIG_TOKEN,
});

export function readServerEnv(key: string): string | undefined {
  const fromSchema = (serverEnv as Record<string, string | undefined>)[key];
  if (fromSchema) return fromSchema;
  return typeof process !== 'undefined' ? process.env[key] : undefined;
}

export function requireServerEnv<K extends keyof ServerEnv>(key: K): NonNullable<ServerEnv[K]> {
  const value = serverEnv[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}
