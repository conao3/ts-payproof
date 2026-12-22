import { Hono } from "hono"
import { getCookie } from "hono/cookie"
import { bodyLimit } from "hono/body-limit"
import * as z from "zod"
import { PayProofError } from "../../../packages/core/src/errors.ts"
import { readSession } from "./auth.ts"
import type { Config } from "./config.ts"
import { voiceStatus } from "./elevenlabs.ts"
import { answerVoiceQuestion, type VoiceStore } from "./voice.ts"
import { VoiceResponseError } from "./voice-errors.ts"

function statusForError(code: PayProofError["code"]): 400 | 401 | 403 | 404 | 409 | 503 {
  switch (code) {
    case "BAD_USER_INPUT":
      return 400
    case "UNAUTHENTICATED":
      return 401
    case "FORBIDDEN":
      return 403
    case "NOT_FOUND":
      return 404
    case "CONFLICT":
      return 409
    default:
      return 503
  }
}

export function createVoiceRoutes(
  store: VoiceStore,
  config: Config,
  fetcher: typeof fetch = fetch,
) {
  const app = new Hono()
  const allowedOrigin = new URL(config.APP_ORIGIN).origin
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store")
    c.header("X-Content-Type-Options", "nosniff")
    const fetchSite = c.req.header("sec-fetch-site")
    if (fetchSite && fetchSite !== "same-origin")
      return c.json({ error: "Cross-site requests are not allowed" }, 403)
    const origin = c.req.header("origin")
    if (c.req.method === "POST") {
      if (!origin || origin !== allowedOrigin) return c.json({ error: "Origin not allowed" }, 403)
    } else if (origin && origin !== allowedOrigin) {
      return c.json({ error: "Origin not allowed" }, 403)
    }
    const actor = readSession(getCookie(c, "payproof_session"), config.SESSION_SIGNING_KEY)
    if (!actor) return c.json({ error: "Sign in to ask about this invoice" }, 401)
    try {
      await store.principal(actor)
    } catch {
      return c.json({ error: "This identity is disabled or unavailable" }, 403)
    }
    return await next()
  })
  app.get("/status", (c) => c.json(voiceStatus(config)))
  app.post("/query", bodyLimit({ maxSize: 2_100_000 }), async (c) => {
    const actor = readSession(getCookie(c, "payproof_session"), config.SESSION_SIGNING_KEY)!
    try {
      let invoiceId: string
      let input: { question?: string; audio?: File }
      if ((c.req.header("content-type") ?? "").startsWith("multipart/form-data")) {
        const body = await c.req.formData()
        invoiceId = z.uuid().parse(body.get("invoiceId"))
        const audio = body.get("audio")
        if (
          !(audio instanceof File) ||
          audio.size === 0 ||
          audio.size > 2_000_000 ||
          !/^(audio\/(webm|ogg|mp4|mpeg|wav)|video\/webm)(;|$)/.test(audio.type)
        )
          return c.json({ error: "Upload an audio recording under 2 MB" }, 400)
        input = { audio }
      } else {
        const body = z
          .object({ invoiceId: z.uuid(), question: z.string().trim().min(2).max(1000) })
          .strict()
          .parse(await c.req.json())
        invoiceId = body.invoiceId
        input = { question: body.question }
      }
      return c.json(await answerVoiceQuestion(store, config, actor, invoiceId, input, fetcher))
    } catch (error) {
      if (error instanceof VoiceResponseError) {
        console.warn("Voice response rejected", {
          stage: error.stage,
          code: error.code,
          issues: error.issues,
        })
        return c.json({ error: error.message, stage: error.stage, code: error.code }, error.status)
      }
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        return c.json(
          {
            error:
              "The invoice or question request was invalid. Select the invoice again and ask a short question",
            stage: "input",
          },
          400,
        )
      if (error instanceof PayProofError)
        return c.json({ error: error.message, code: error.code }, statusForError(error.code))
      return c.json({ error: "Voice questions are temporarily unavailable" }, 503)
    }
  })
  return app
}
