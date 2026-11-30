/**
 * first-response — an OpenCode (V2) plugin.
 *
 * When a new session is created, the model is asked for an opening response
 * (or a fixed text is used). On every model request in that session the plugin
 * inserts it as the model's first reply, right after the first user message:
 *
 *   user:       your first message
 *   assistant:  <the stored first response>   <- inserted
 *   assistant:  the model's actual reply
 *   ...
 *
 * The message lives only in the request context: it isn't saved to the
 * session history or shown in the UI, and it is re-added after compaction.
 *
 * Install: put this folder at .opencode/plugins/first-response/ (per project)
 * or ~/.config/opencode/plugins/first-response/ (global).
 */
import { Plugin } from "@opencode/plugin"

interface Options {
  /** "generate" asks the model; "static" uses `text` as-is. */
  mode: "generate" | "static"
  /** Prompt used to generate the first response in "generate" mode. */
  prompt: string
  /** The first response used in "static" mode. */
  text: string
  /** Generate as soon as the session is created instead of on the first request. */
  eager: boolean
  /** Also give subagent sessions their own first response. */
  includeChildSessions: boolean
  /** Hard cap on the stored response. */
  maxChars: number
}

// Edit these, or override them with plugin options in opencode.jsonc.
const DEFAULTS: Options = {
  mode: "generate",
  prompt:
    "A new session is starting. Before my first request, write a short opening note: " +
    "what this project appears to be, the conventions and constraints you can see in your instructions, " +
    "and how you intend to approach work here. Under 200 words, no preamble.",
  text: "",
  eager: true,
  includeChildSessions: false,
  maxChars: 4000,
}

type Stored = { text: string } | { skip: true }
const key = (sessionID: string) => `first-response/${sessionID}`

export default Plugin.define({
  id: "first-response",
  async setup(ctx) {
    const opts: Options = { ...DEFAULTS, ...(ctx.options as Partial<Options>) }
    const pending = new Map<string, Promise<string | undefined>>()
    const log = (...args: unknown[]) => console.log("[first-response]", ...args)

    async function load(sessionID: string): Promise<string | undefined> {
      const stored = (await ctx.storage.get(key(sessionID))) as Stored | undefined
      if (stored) return "text" in stored ? stored.text : undefined

      if (!opts.includeChildSessions) {
        const info = await ctx.session.get({ sessionID })
        if (info.parentID) {
          await ctx.storage.set(key(sessionID), { skip: true })
          return undefined
        }
      }

      const raw =
        opts.mode === "static"
          ? opts.text
          : (await ctx.session.generate({ sessionID, prompt: opts.prompt })).text
      const text = raw.trim().slice(0, opts.maxChars)
      if (!text) return undefined

      await ctx.storage.set(key(sessionID), { text })
      log(`stored first response for ${sessionID} (${text.length} chars)`)
      return text
    }

    // One generation per session, shared by the eager path and the request hook.
    function ensure(sessionID: string): Promise<string | undefined> {
      let p = pending.get(sessionID)
      if (!p) {
        p = load(sessionID).catch((err) => {
          pending.delete(sessionID) // allow a retry on the next request
          log(`failed for ${sessionID}:`, err)
          return undefined
        })
        pending.set(sessionID, p)
      }
      return p
    }

    // A fork copies its parent's history, so it inherits the parent's first response.
    await ctx.session.hook("fork", async ({ sessionID }) => {
      const info = await ctx.session.get({ sessionID })
      if (!info.parentID) return
      const parent = await ensure(info.parentID)
      if (!parent) return
      await ctx.storage.set(key(sessionID), { text: parent })
      pending.set(sessionID, Promise.resolve(parent))
    })

    // Insert the stored response as the model's reply to the first user message.
    await ctx.session.hook("context", async (event) => {
      const text = await ensure(event.sessionID)
      if (!text) return

      const first = event.messages.findIndex((message) => message.role === "user")
      if (first === -1) return

      // A plain object is fine here: OpenCode rebuilds any message that carries
      // `metadata` into a real message (and strips the metadata) after hooks run.
      // The metadata must stay set for that to happen.
      const reply = {
        role: "assistant",
        content: [{ type: "text", text }],
        metadata: { source: "first-response" },
      } as unknown as (typeof event.messages)[number]

      // Same position and text on every request, so prompt caching keeps working.
      event.messages.splice(first + 1, 0, reply)
    })

    // Generate eagerly on creation; clean up on deletion.
    const controller = new AbortController()
    void (async () => {
      try {
        const events = ctx.event.subscribe({
          types: ["session.created", "session.deleted"],
          signal: controller.signal,
        })
        for await (const event of events) {
          const { sessionID } = event.data
          if (event.type === "session.created") {
            if (opts.eager && (opts.includeChildSessions || !event.data.parentID)) void ensure(sessionID)
          } else {
            pending.delete(sessionID)
            await ctx.storage.remove(key(sessionID)).catch(() => {})
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) log("event stream stopped:", err)
      }
    })()

    return () => controller.abort()
  },
})
