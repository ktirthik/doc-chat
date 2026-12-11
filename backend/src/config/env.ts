import path from 'path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Real env vars win; .env at the repo root is a local-dev convenience.
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    DATABASE_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must start with postgres:// or postgresql://'),
    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    JWT_EXPIRES_IN: z.string().min(1).default('7d'),
    OPENAI_API_KEY: z.string().min(1, 'OPENAI_API_KEY is required'),
    ANTHROPIC_API_KEY: z.string().min(1, 'ANTHROPIC_API_KEY is required'),
    EMBEDDING_MODEL: z.string().min(1).default('text-embedding-3-small'),
    CHAT_MODEL: z.string().min(1).default('claude-sonnet-4-6'),
    GENERATION_MODEL: z.string().min(1).default('gpt-4o-mini'),
    UPLOAD_DIR: z.string().min(1).default('./uploads'),
    MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(200).default(50),
    FRONTEND_URL: z.string().url().default('http://localhost:3000'),
    LLAMA_CLOUD_API_KEY: z.string().min(1).optional(),
  })
  .strict();

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const { NODE_ENV, PORT, DATABASE_URL, JWT_SECRET, JWT_EXPIRES_IN, OPENAI_API_KEY,
    ANTHROPIC_API_KEY, EMBEDDING_MODEL, CHAT_MODEL, GENERATION_MODEL, UPLOAD_DIR,
    MAX_UPLOAD_MB, FRONTEND_URL, LLAMA_CLOUD_API_KEY } = process.env;

  const parsed = envSchema.safeParse({
    NODE_ENV, PORT, DATABASE_URL, JWT_SECRET, JWT_EXPIRES_IN, OPENAI_API_KEY,
    ANTHROPIC_API_KEY, EMBEDDING_MODEL, CHAT_MODEL, GENERATION_MODEL, UPLOAD_DIR,
    MAX_UPLOAD_MB, FRONTEND_URL, LLAMA_CLOUD_API_KEY,
  });

  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    console.error(`Invalid environment configuration:\n${lines.join('\n')}`);
    process.exit(1);
  }

  if (parsed.data.NODE_ENV === 'production' && /change[-_ ]?me|dev-secret/i.test(parsed.data.JWT_SECRET)) {
    console.error('Invalid environment configuration:\n  - JWT_SECRET: placeholder value not allowed in production');
    process.exit(1);
  }

  return Object.freeze(parsed.data);
}

export const env = loadEnv();
