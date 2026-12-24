import * as z from "zod"
import { isPlaceholderValue } from "../../../packages/core/src/secret.ts"

const nonPlaceholder = (min: number, max?: number) => {
  const base = max ? z.string().min(min).max(max) : z.string().min(min)
  return base.refine((value) => !isPlaceholderValue(value), {
    message: "Replace placeholder configuration values before starting the server",
  })
}

const nonPlaceholderUrl = () =>
  z.url().refine((value) => !isPlaceholderValue(value), {
    message: "Replace placeholder URL values before starting the server",
  })

const configSchema = z.object({
  MONGODB_URI: nonPlaceholder(1),
  MONGODB_DB: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  LLM_BASE_URL: nonPlaceholderUrl(),
  LLM_API_KEY: nonPlaceholder(1),
  LLM_MODEL: nonPlaceholder(1),
  MOCK_PAYMENT_API_URL: nonPlaceholderUrl(),
  PAYMENT_API_KEY: nonPlaceholder(32),
  SESSION_SIGNING_KEY: nonPlaceholder(32),
  OPERATOR_ACCESS_KEY: nonPlaceholder(16),
  APPROVER_ACCESS_KEY: nonPlaceholder(16),
  SECOND_APPROVER_ACCESS_KEY: nonPlaceholder(16),
  APP_ORIGIN: nonPlaceholderUrl(),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
  ELEVENLABS_API_KEY: nonPlaceholder(1).optional(),
  ELEVENLABS_VOICE_ID: nonPlaceholder(1, 100).optional(),
  ELEVENLABS_STT_MODEL: z.string().min(1).optional(),
  ELEVENLABS_TTS_MODEL: z.string().min(1).optional(),
})
export type Config = z.infer<typeof configSchema>
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = configSchema.parse(env)
  const secrets = [
    config.PAYMENT_API_KEY,
    config.SESSION_SIGNING_KEY,
    config.OPERATOR_ACCESS_KEY,
    config.APPROVER_ACCESS_KEY,
    config.SECOND_APPROVER_ACCESS_KEY,
  ]
  if (new Set(secrets).size !== secrets.length)
    throw new Error(
      "PAYMENT_API_KEY, SESSION_SIGNING_KEY, OPERATOR_ACCESS_KEY, APPROVER_ACCESS_KEY, and SECOND_APPROVER_ACCESS_KEY must all differ",
    )
  return config
}
