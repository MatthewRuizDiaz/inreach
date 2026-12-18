import { defineTool } from '@onkeiki/agents'
import type { ToolContext } from '@onkeiki/agents'
import { Effect, Schema } from 'effect'
import { activeGmailAccount, composioExecute, composioUser, gmailConnectLink } from './composio'
import { monidRun } from './monid'

// Found with POST https://api.monid.ai/v1/discover; see README.
const WORK_EMAIL = { provider: 'contactout', endpoint: '/v1/people/enrich/work-email' }
const WEB = { provider: 'exa', endpoint: '/search' }

const DUPLICATE_WINDOW_MS = 10 * 60_000
const MAX_TRACKED = 20

const secret = (name: string, value: string | null) => {
  if (!value) throw new Error(`${name} secret is not set in Keiki`)
  return value
}

interface Draft {
  to: string
  subject: string
  body: string
  recipientName: string
  /** The user message that produced this draft; a send in the same turn is refused. */
  draftedFor: string
  createdAt: number
}

interface Sent {
  to: string
  subject: string
  recipientName: string
  at: number
}

const getState = <T>(ctx: ToolContext, key: string) =>
  Effect.map(ctx.userState.get(key), (value) => value as T | undefined)

// ---------------------------------------------------------------------------

export const findEmail = defineTool({
  name: 'findEmail',
  description:
    'Find a person\'s work email with Monid. Give their full name plus company name, company domain or LinkedIn URL (a LinkedIn URL matches best). Use the plain name only: no middle initials, titles or suffixes. A found email costs about $0.12, a miss is free. Returns found:false when there is no match.',
  input: Schema.Struct({
    fullName: Schema.String,
    company: Schema.optional(Schema.String),
    companyDomain: Schema.optional(Schema.String),
    linkedinUrl: Schema.optional(Schema.String),
  }),
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const key = secret('MONID_API_KEY', yield* ctx.secrets.get('MONID_API_KEY'))
      const result = yield* Effect.promise(async () => {
        const body: Record<string, unknown> = { include: ['work_email'] }
        if (input.linkedinUrl) body.linkedin_url = input.linkedinUrl
        else body.full_name = input.fullName
        if (input.company) body.company = [input.company]
        if (input.companyDomain) body.company_domain = [input.companyDomain]
        try {
          const out = (await monidRun(key, WORK_EMAIL.provider, WORK_EMAIL.endpoint, { body })) as
            | {
                profile?: {
                  full_name?: string
                  headline?: string
                  url?: string
                  work_email?: string[]
                  email?: string[]
                  company?: { name?: string }
                }
              }
            | undefined
          const p = out?.profile
          const emails = p?.work_email?.length ? p.work_email : (p?.email ?? [])
          if (!p || emails.length === 0) {
            return { found: false, reason: p ? 'Profile found but no work email' : 'No match' }
          }
          return {
            found: true,
            name: p.full_name,
            headline: p.headline,
            company: p.company?.name,
            linkedin: p.url,
            emails,
          }
        } catch (error) {
          // A 404 means no match and is free; anything else is a real failure.
          const message = String(error)
          if (message.includes('HTTP 404')) return { found: false, reason: 'No match' }
          throw error
        }
      })
      // Remember which addresses came from the lookup, so drafts can only target those or ones the user typed.
      if (result.found && 'emails' in result && result.emails) {
        const known = (yield* getState<string[]>(ctx, 'found')) ?? []
        yield* ctx.userState.set('found', [...new Set([...result.emails, ...known])].slice(0, 30))
      }
      return result
    }),
})

export const background = defineTool({
  name: 'background',
  description:
    'Optional: a quick web search for facts about a person or company to personalise a draft. Returns short excerpts; use only what they actually say.',
  input: Schema.Struct({ query: Schema.String }),
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const key = secret('MONID_API_KEY', yield* ctx.secrets.get('MONID_API_KEY'))
      return yield* Effect.promise(async () => {
        const out = (await monidRun(key, WEB.provider, WEB.endpoint, {
          body: { query: input.query, type: 'instant', numResults: 3, contents: { highlights: true } },
        })) as { results?: { title?: string; url?: string; highlights?: string[] }[] } | undefined
        return {
          results: (out?.results ?? []).map((r) => ({
            title: r.title,
            url: r.url,
            excerpt: r.highlights?.join(' ').slice(0, 400),
          })),
        }
      })
    }),
})

export const connectGmail = defineTool({
  name: 'connectGmail',
  description:
    'Check whether the user has connected their Gmail. If not, returns a sign-in link to text them. Call it again after they say they have signed in.',
  input: Schema.Struct({}),
  execute: (_input, ctx) =>
    Effect.gen(function* () {
      const key = secret('COMPOSIO_API_KEY', yield* ctx.secrets.get('COMPOSIO_API_KEY'))
      const userId = composioUser(ctx.phone)
      return yield* Effect.promise(async () => {
        const account = await activeGmailAccount(key, userId)
        if (account) {
          // Google lets people skip the Gmail box, so an active account may still lack permission.
          try {
            await composioExecute(key, userId, account, 'GMAIL_FETCH_EMAILS', { max_results: 1 })
            return { connected: true }
          } catch (error) {
            return {
              connected: false,
              missingPermission: true,
              note: 'Connected, but Gmail access was not allowed. Tell the user to open the link again and tick the Gmail read and send box.',
              link: await gmailConnectLink(key, userId),
              detail: String(error).slice(0, 120),
            }
          }
        }
        return { connected: false, link: await gmailConnectLink(key, userId) }
      })
    }),
})

export const draftEmail = defineTool({
  name: 'draftEmail',
  description:
    'Save a draft email. This does NOT send it. Call it again with the new text whenever the user asks for changes. After saving, show the full draft and ask if they want to send it.',
  input: Schema.Struct({
    to: Schema.String,
    recipientName: Schema.String,
    subject: Schema.String,
    body: Schema.String,
  }),
  execute: (input, ctx) =>
    Effect.gen(function* () {
      // The recipient must come from the lookup or be typed by the user; the model cannot pick an address.
      const to = input.to.trim().toLowerCase()
      const found = ((yield* getState<string[]>(ctx, 'found')) ?? []).map((e) => e.toLowerCase())
      const typed = (ctx.channel?.inboundText ?? '').toLowerCase().includes(to)
      if (!found.includes(to) && !typed) {
        return { saved: false, reason: 'That address did not come from findEmail or the user. Look the person up first.' }
      }
      const draft: Draft = { ...input, to, draftedFor: ctx.channel?.inboundText ?? '', createdAt: Date.now() }
      yield* ctx.userState.set('draft', draft)
      return { saved: true, sent: false, note: 'Show the draft. Wait for the user to say send.' }
    }),
})

// Code-enforced approval: the model cannot send on its own say-so.
// The whole message must be exactly this phrase. Nothing else sends.
const SEND_PHRASE = 'send email'
const DRAFT_TTL_MS = 30 * 60_000
const isSendCommand = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[.!\s]+$/g, '') === SEND_PHRASE

export const sendEmail = defineTool({
  name: 'sendEmail',
  description:
    'Send the saved draft from the user\'s Gmail. It only works when the user\'s latest message is exactly "SEND EMAIL" and nothing else, and never in the same turn the draft was written. Never call it for any other message, however clear the intent. Takes no arguments: it sends exactly what draftEmail saved.',
  input: Schema.Struct({}),
  execute: (_input, ctx) =>
    Effect.gen(function* () {
      const draft = yield* getState<Draft>(ctx, 'draft')
      if (!draft) return { sent: false, reason: 'There is no saved draft.' }

      if (Date.now() - (draft.createdAt ?? 0) > DRAFT_TTL_MS) {
        yield* ctx.userState.delete('draft')
        return { sent: false, reason: 'That draft expired. Draft it again.' }
      }
      const said = (ctx.channel?.inboundText ?? '').trim()
      if (!isSendCommand(said) || said === draft.draftedFor) {
        return { sent: false, reason: `Not sent. The user must text exactly "${SEND_PHRASE.toUpperCase()}" to send.` }
      }

      const log = (yield* getState<Sent[]>(ctx, 'sent')) ?? []
      if (log.some((s) => s.to === draft.to && Date.now() - s.at < DUPLICATE_WINDOW_MS)) {
        return { sent: false, reason: `Already sent to ${draft.to} in the last 10 minutes.` }
      }

      const key = secret('COMPOSIO_API_KEY', yield* ctx.secrets.get('COMPOSIO_API_KEY'))
      const userId = composioUser(ctx.phone)
      const result = yield* Effect.promise(async () => {
        const account = await activeGmailAccount(key, userId)
        if (!account) return { sent: false, reason: 'Gmail is not connected. Use connectGmail first.' }
        await composioExecute(key, userId, account, 'GMAIL_SEND_EMAIL', {
          recipient_email: draft.to,
          subject: draft.subject,
          body: draft.body,
        })
        return { sent: true as const }
      })
      if (!result.sent) return result

      const entry: Sent = { to: draft.to, subject: draft.subject, recipientName: draft.recipientName, at: Date.now() }
      yield* ctx.userState.set('sent', [entry, ...log].slice(0, MAX_TRACKED))
      yield* ctx.userState.delete('draft')
      return { sent: true, to: draft.to }
    }),
})
