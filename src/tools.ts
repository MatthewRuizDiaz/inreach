import { defineTool } from '@onkeiki/agents'
import type { ToolContext } from '@onkeiki/agents'
import { Effect, Schema } from 'effect'
import { activeGmailAccount, composioExecute, composioUser, gmailConnectLink } from './composio'
import { monidRun } from './monid'

// Endpoint paths were found with Monid's discover/inspect calls; see README.
const FREE_EMAIL = { provider: 'sft', endpoint: '/free/people/enrich' }
const APOLLO_PERSON = { provider: 'apollo', endpoint: '/people/match' }
const APOLLO_COMPANY = { provider: 'apollo', endpoint: '/organizations/enrich' }
const FREE_LINKEDIN = { provider: 'sft', endpoint: '/free/linkedin/enrich' }
const WEB = { provider: 'exa', endpoint: '/search' }

const DUPLICATE_WINDOW_MS = 10 * 60_000
const MAX_TRACKED = 20

/** Demo budget: lookups and extra-info requests each person may run. Enforced in code, not in the prompt. */
const MAX_LOOKUPS = 5
const MAX_ENRICHMENTS = 10
/** The free lookup can take about a minute, so there is no short cutoff. This is only a safety net; Monid's own poll limits end most runs sooner. */
const LOOKUP_DEADLINE_MS = 100_000

/** Shown after a lookup and after each extra-info reply. Code writes it, so it is always worded the same. */
const NEXT_MENU = `What next? Reply with a number:
1 Company info
2 Funding info
3 Their LinkedIn profile
4 Web search
5 Try another source for the email
6 Write the email`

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

/** The last person looked up, so extra-info requests use code-held facts, not the model's. */
interface Subject {
  email?: string
  name: string
  company?: string
  domain?: string
  linkedin?: string
}

const getState = <T>(ctx: ToolContext, key: string) =>
  Effect.map(ctx.userState.get(key), (value) => value as T | undefined)

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {}

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

/** Resolve with the value, or with null if it fails or is not done by the deadline. Never rejects. */
const settle = <T>(work: Promise<T>, ms: number): Promise<{ value: T | null; error?: string }> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ value: null, error: 'timed out' }), ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve({ value })
      },
      (error) => {
        clearTimeout(timer)
        resolve({ value: null, error: String(error) })
      },
    )
  })

const splitName = (fullName: string) => {
  const parts = fullName.trim().split(/\s+/)
  return { first: parts[0] ?? '', last: parts.length > 1 ? (parts[parts.length - 1] ?? '') : '' }
}

const joinList = (items: string[]) =>
  items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`

/** The user's whole message must be exactly this to search by name instead of LinkedIn link. */
const isNoLinkedin = (text: string) => text.trim().toLowerCase().replace(/[.!\s]+$/g, '') === 'no linkedin'

const looksLikeDomain = (value: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(value)

// ---------------------------------------------------------------------------

interface Candidate {
  email: string
  sources: string[]
  apolloStatus?: string
}

export const findEmail = defineTool({
  name: 'findEmail',
  description:
    'Find a person\'s work email. Give a LinkedIn URL when the user has one: without it, the lookup refuses until the user texts exactly NO LINKEDIN, then give the full name plus company name or company domain. Use the plain name: no middle initials, titles or suffixes. It checks several sources and returns a ready-made `message`: show it to the user exactly as written. Limited to a few lookups per person.',
  input: Schema.Struct({
    fullName: Schema.String,
    company: Schema.optional(Schema.String),
    companyDomain: Schema.optional(Schema.String),
    linkedinUrl: Schema.optional(Schema.String),
  }),
  execute: (input, ctx) =>
    Effect.gen(function* () {
      // LinkedIn links match best, so a name-only lookup needs the user's own typed opt-out, checked here in code.
      const linkedinGiven = /linkedin\.com\/(in|pub)\//i.test(asString(input.linkedinUrl) ?? '')
      if (!linkedinGiven && !isNoLinkedin(ctx.channel?.inboundText ?? '')) {
        return {
          found: false,
          needsLinkedin: true,
          message: `Send ${input.fullName}'s LinkedIn link: it finds the right person far more often. No link? Reply NO LINKEDIN and I will search by name.`,
        }
      }

      const used = (yield* getState<number>(ctx, 'lookups')) ?? 0
      if (used >= MAX_LOOKUPS) {
        return {
          found: false,
          limited: true,
          message: `You have used all ${MAX_LOOKUPS} lookups this demo allows per person.`,
        }
      }
      yield* ctx.userState.set('lookups', used + 1)

      const key = secret('MONID_API_KEY', yield* ctx.secrets.get('MONID_API_KEY'))
      const { first, last } = splitName(input.fullName)
      const linkedin = asString(input.linkedinUrl)
      const company = asString(input.company)
      const domainInput = asString(input.companyDomain) ?? (company && looksLikeDomain(company) ? company : undefined)
      const domain = domainInput?.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')

      const lookup = yield* Effect.promise(async () => {
        const freeBody: Record<string, unknown> | null = linkedin
          ? { url: linkedin }
          : domain && first && last
            ? { firstName: first, lastName: last, companyDomain: domain }
            : null

        const apolloQuery: Record<string, unknown> = {}
        if (linkedin) apolloQuery.linkedin_url = linkedin
        if (first) apolloQuery.first_name = first
        if (last) apolloQuery.last_name = last
        if (domain) apolloQuery.domain = domain
        else if (company) apolloQuery.organization_name = company

        // Start both. Apollo answers in seconds; the free lookup can take about a minute.
        const freeRun = freeBody
          ? settle(monidRun(key, FREE_EMAIL.provider, FREE_EMAIL.endpoint, { body: freeBody }, 45), LOOKUP_DEADLINE_MS)
          : Promise.resolve({ value: null, error: 'skipped' })
        const apollo =
          Object.keys(apolloQuery).length > 0
            ? await settle(
                monidRun(key, APOLLO_PERSON.provider, APOLLO_PERSON.endpoint, { queryParams: apolloQuery }),
                LOOKUP_DEADLINE_MS,
              )
            : { value: null, error: 'skipped' }
        // A verified Apollo answer is enough: do not make the user wait for the slow free lookup.
        const apolloPerson = asRecord(asRecord(apollo.value).person)
        const apolloVerified = !!asString(apolloPerson.email) && apolloPerson.email_status === 'verified'
        const free = apolloVerified ? { value: null, error: 'not needed' } : await freeRun
        return { free, apollo }
      })

      // Collect every address with the sources that returned it.
      const found = new Map<string, Candidate>()
      const add = (email: string | undefined, source: string, apolloStatus?: string) => {
        const e = email?.trim().toLowerCase()
        if (!e || !e.includes('@')) return
        const existing = found.get(e) ?? { email: e, sources: [] }
        if (!existing.sources.includes(source)) existing.sources.push(source)
        if (apolloStatus) existing.apolloStatus = apolloStatus
        found.set(e, existing)
      }

      add(asString(asRecord(lookup.free.value).email), 'free lookup')

      const apolloPerson = asRecord(asRecord(lookup.apollo.value).person)
      add(asString(apolloPerson.email), 'Apollo', asString(apolloPerson.email_status))

      // What the user can be told about the person, from the best-matching source.
      const profileName = asString(apolloPerson.name) 
      const title = asString(apolloPerson.title) 
      const apolloOrg = asRecord(apolloPerson.organization)
      const orgName = asString(apolloOrg.name) ?? company
      const orgDomain = asString(apolloOrg.primary_domain) ?? domain
      const linkedinUrl = asString(apolloPerson.linkedin_url) ?? linkedin

      const candidates = [...found.values()]
      // Remember what the lookup returned, so drafts can only target those or ones the user typed.
      if (candidates.length) {
        const known = (yield* getState<string[]>(ctx, 'found')) ?? []
        yield* ctx.userState.set('found', [...new Set([...candidates.map((c) => c.email), ...known])].slice(0, 30))
        const subject: Subject = { email: undefined, name: profileName ?? input.fullName, company: orgName, domain: orgDomain, linkedin: linkedinUrl }
        yield* ctx.userState.set('subject', subject)
      }

      const checked = [
        lookup.free.error === 'skipped' ? null : 'free lookup',
        lookup.apollo.error === 'skipped' ? null : 'Apollo',
      ].filter((x): x is string => x !== null)
      const answered = [lookup.free.value, lookup.apollo.value].filter((v) => v !== null).length

      if (candidates.length === 0) {
        const everyoneFailed = answered === 0 && checked.length > 0
        return {
          found: false,
          message: everyoneFailed
            ? `The lookup did not respond (free lookup: ${lookup.free.error ?? 'no answer'}; Apollo: ${lookup.apollo.error ?? 'no answer'}). Try again in a minute.`
            : 'No work email found. Send their LinkedIn link and I will try once more.',
        }
      }

      // Most sources agreeing wins; ties go to the address Apollo verified.
      candidates.sort(
        (a, b) =>
          b.sources.length - a.sources.length ||
          Number(b.apolloStatus === 'verified') - Number(a.apolloStatus === 'verified'),
      )
      const best = candidates[0]!
      const verified = best.apolloStatus === 'verified'
      // A catch-all domain accepts mail to any address, so "verified" there proves little.
      const catchAll = verified && apolloPerson.email_domain_catchall === true && asString(apolloPerson.email)?.toLowerCase() === best.email
      yield* ctx.userState.set('subject', {
        ...((yield* getState<Subject>(ctx, 'subject')) ?? { name: profileName ?? input.fullName }),
        email: best.email,
      })
      const lines = [
        `Found ${best.email}${profileName ? ` for ${profileName}` : ''}${title ? `, ${title}` : ''}${orgName ? ` at ${orgName}` : ''}.`,
        catchAll
          ? 'This company accepts mail to any address, so I can\'t confirm this one is real.'
          : verified
            ? 'Verified: it should accept mail.'
            : 'Not verified. It may bounce.',
      ]
      for (const other of candidates.slice(1)) lines.push(`Also returned: ${other.email}.`)
      lines.push('', NEXT_MENU)

      return {
        found: true,
        email: best.email,
        verified,
        catchAll,
        sourcesAgreeing: best.sources.length,
        sourcesChecked: checked.length,
        alternatives: candidates.slice(1).map((c) => c.email),
        name: profileName,
        title,
        company: orgName,
        message: lines.join('\n'),
      }
    }),
})

// ---------------------------------------------------------------------------

const TOPICS = ['company', 'funding', 'profile', 'web', 'othersource'] as const
type Topic = (typeof TOPICS)[number]

export const learnMore = defineTool({
  name: 'learnMore',
  description:
    'Extra information about the person last looked up. Run ONLY when the user picks a topic from the offer. Topics: company (size, industry, location, revenue), funding (funding stage and total raised), profile (their public LinkedIn profile), web (a short web search about them, pass a query), othersource (tries the free lookup, a different source for their email that may return a different address). Returns a ready-made `message`: show it exactly as written.',
  input: Schema.Struct({
    topic: Schema.Literals(TOPICS),
    query: Schema.optional(Schema.String),
  }),
  execute: (input, ctx) =>
    Effect.gen(function* () {
      const subject = yield* getState<Subject>(ctx, 'subject')
      if (!subject) return { ok: false, message: 'Look someone up first.' }

      // Only the paid topics count toward the cap.
      if (input.topic === 'company' || input.topic === 'funding' || input.topic === 'web') {
        const used = (yield* getState<number>(ctx, 'enrichments')) ?? 0
        if (used >= MAX_ENRICHMENTS) {
          return { ok: false, message: `You have used all ${MAX_ENRICHMENTS} extra-info requests this demo allows per person.` }
        }
        yield* ctx.userState.set('enrichments', used + 1)
      }

      const key = secret('MONID_API_KEY', yield* ctx.secrets.get('MONID_API_KEY'))
      const topic: Topic = input.topic

      const outcome = yield* Effect.promise(async () => {
        try {
          if (topic === 'company' || topic === 'funding') {
            const query: Record<string, unknown> = {}
            if (subject.domain) query.domain = subject.domain
            else if (subject.company) query.name = subject.company
            if (Object.keys(query).length === 0) return { ok: false, message: 'I do not know their company.' }
            const out = asRecord(asRecord(await monidRun(key, APOLLO_COMPANY.provider, APOLLO_COMPANY.endpoint, { queryParams: query })).organization)
            if (!asString(out.name)) return { ok: false, message: 'No company match found.' }
            const pick = (label: string, v: unknown) =>
              v === undefined || v === null || v === '' ? null : `${label}: ${String(v)}`
            const lines =
              topic === 'company'
                ? [
                    asString(out.name),
                    pick('Industry', asString(out.industry)),
                    pick('Employees', out.estimated_num_employees),
                    pick('Revenue', asString(out.organization_revenue_printed)),
                    pick('Founded', out.founded_year),
                    pick('Location', [out.city, out.state, out.country].filter(Boolean).join(', ')),
                  ]
                : [
                    `${asString(out.name)} funding`,
                    pick('Stage', asString(out.latest_funding_stage)),
                    pick('Total raised', asString(out.total_funding_printed)),
                    pick('Latest round', asString(out.latest_funding_round_date)?.slice(0, 10)),
                  ]
            const body = lines.filter((l): l is string => !!l)
            if (topic === 'funding' && body.length === 1) return { ok: true, message: `No funding data on file for ${body[0]!.replace(' funding', '')}.` }
            return { ok: true, message: body.join('\n') }
          }

          if (topic === 'othersource') {
            const { first, last } = splitName(subject.name)
            const body: Record<string, unknown> | null = subject.linkedin
              ? { url: subject.linkedin }
              : subject.domain && first && last
                ? { firstName: first, lastName: last, companyDomain: subject.domain }
                : null
            if (!body) return { ok: false, message: 'I need their LinkedIn link or company domain for that.' }
            const out = asRecord(await monidRun(key, FREE_EMAIL.provider, FREE_EMAIL.endpoint, { body }, 45))
            const email = asString(out.email)?.toLowerCase()
            if (!email) return { ok: true, message: 'The other source found no email.' }
            const own = out.verified === true ? 'its own check says verified' : 'its own check did not verify it'
            return {
              ok: true,
              newEmail: email,
              message:
                email === subject.email?.toLowerCase()
                  ? `The other source found the same address: ${email} (${own}).`
                  : `The other source found a different address: ${email} (${own}). Check which is right before sending.`,
            }
          }

          if (topic === 'profile') {
            if (!subject.linkedin) return { ok: false, message: 'I need their LinkedIn link for that.' }
            const out = asRecord(await monidRun(key, FREE_LINKEDIN.provider, FREE_LINKEDIN.endpoint, { body: { url: subject.linkedin } }))
            const skills = (Array.isArray(out.skills) ? out.skills : [])
              .map((x) => (typeof x === 'string' ? x : asString(asRecord(x).name)))
              .filter((x): x is string => !!x)
              .slice(0, 5)
            const lines = [
              asString(out.name),
              asString(out.headline),
              asString(out.title) && asString(out.company) ? `Now: ${asString(out.title)} at ${asString(out.company)}` : null,
              asString(out.location) ? `Location: ${asString(out.location)}` : null,
              asString(out.bio) ? `About: ${asString(out.bio)!.slice(0, 300)}` : null,
              skills.length ? `Skills: ${skills.join(', ')}` : null,
            ].filter((l): l is string => !!l)
            return { ok: true, message: lines.length ? lines.join('\n') : 'Their public profile had no details.' }
          }

          const q = asString(input.query) ?? `${subject.name} ${subject.company ?? ''}`.trim()
          const out = (await monidRun(key, WEB.provider, WEB.endpoint, {
            body: { query: q, type: 'instant', numResults: 3, contents: { highlights: true } },
          })) as { results?: { title?: string; url?: string; highlights?: string[] }[] } | undefined
          const items = (out?.results ?? [])
            .filter((r) => r.title && r.url)
            .map((r) => `${r.title}\n${r.url}`)
          return { ok: true, message: items.length ? items.join('\n\n') : 'Nothing useful found.' }
        } catch (error) {
          // A miss from a provider is often free; do not guess, just say it failed.
          return { ok: false, message: `That lookup failed: ${String(error).slice(0, 100)}` }
        }
      })
      // An address from the other source may be used in a draft, like any looked-up address.
      const newEmail = 'newEmail' in outcome ? (outcome as { newEmail?: string }).newEmail : undefined
      if (newEmail) {
        const known = (yield* getState<string[]>(ctx, 'found')) ?? []
        yield* ctx.userState.set('found', [...new Set([newEmail, ...known])].slice(0, 30))
      }
      const base = outcome as { ok: boolean; message: string }
      return { ...outcome, message: `${base.message}\n\n${NEXT_MENU}` }
    }),
})

// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Drafts are built by code from the user's own words. The model supplies the blanks, never the sentences around them.

interface Template {
  subject: string
  fields: Record<string, string>
  build: (v: Record<string, string>, first: string) => string
}

const TEMPLATES: Record<number, Template> = {
  1: {
    subject: 'Quick hello',
    fields: {
      opener: 'one specific opener: what prompted you to write',
      why: 'why they would care to talk to you, one sentence',
      question: 'a small question they can answer in a line',
    },
    build: (v, first) => `Hi ${first},\n\n${end(v.opener!, '.')}\n\n${end(v.why!, '.')}\n\n${end(v.question!, '?')}`,
  },
  2: {
    subject: 'Could I ask for your advice?',
    fields: {
      who: 'who you are, one line',
      working: 'what you are working on or trying to decide',
      question: 'your specific question',
    },
    build: (v, first) =>
      `Hi ${first},\n\nI am ${end(v.who!, '.')}\n\n${end(v.working!, '.')}\n\nCould I get 15 minutes, or even a few lines by email, on ${end(v.question!, '?')}`,
  },
  3: {
    subject: 'A quick idea',
    fields: {
      offer: 'what you offer, one line',
      result: 'the result it gives people like them',
      proof: 'one proof point',
    },
    build: (v, first) => `Hi ${first},\n\n${end(v.offer!, '.')}\n\n${end(v.result!, '.')}\n\n${end(v.proof!, '.')}\n\nWorth a short call?`,
  },
  4: {
    subject: 'Could you point me to the right person?',
    fields: {
      who: 'who you are and why you are writing',
      target: 'the person or role you hope to reach',
    },
    build: (v, first) =>
      `Hi ${first},\n\n${end(v.who!, '.')}\n\nI am hoping to reach ${end(v.target!, '.')}\n\nWould you be willing to introduce me, or point me to the right person?`,
  },
}

/** End a blank with exactly one terminal mark, whatever the user typed. */
const end = (text: string, mark: '.' | '?') => `${text.replace(/[.!?…\s]+$/g, '')}${mark}`

const MAX_WORDS = 120

export const draftEmail = defineTool({
  name: 'draftEmail',
  description:
    'Save a draft email built from a fixed template and the user\'s own words. This does NOT send it. template: 1 conversation, 2 advice or 15 minutes, 3 pitch, 4 intro. blanks: one entry per blank, using the user\'s own words. Call it again with the new blanks whenever the user asks for changes. Returns `message`: show it to the user exactly as written, character for character.',
  input: Schema.Struct({
    to: Schema.String,
    recipientName: Schema.String,
    senderName: Schema.String,
    template: Schema.Number,
    blanks: Schema.Record(Schema.String, Schema.String),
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

      const template = TEMPLATES[input.template]
      if (!template) return { saved: false, reason: 'template must be 1, 2, 3 or 4.' }
      const missing = Object.entries(template.fields)
        .filter(([name]) => !asString(input.blanks[name]))
        .map(([name, label]) => `${name} (${label})`)
      if (missing.length) return { saved: false, reason: `Missing blanks: ${missing.join('; ')}. Ask the user for them.` }

      const first = input.recipientName.trim().split(/\s+/)[0] ?? ''
      const values = Object.fromEntries(Object.keys(template.fields).map((n) => [n, input.blanks[n]!.trim()]))
      const sender = input.senderName.trim()
      if (!first || !sender) return { saved: false, reason: 'Need the recipient\'s name and the sender\'s name.' }
      const body = `${template.build(values, first)}\n\nThanks,\n${sender}`
      const words = body.split(/\s+/).length
      if (words > MAX_WORDS) return { saved: false, reason: `That is ${words} words. Keep the email under ${MAX_WORDS}: ask the user to shorten the blanks.` }

      const subject = template.subject
      const draft: Draft = { to, subject, body, recipientName: input.recipientName, draftedFor: ctx.channel?.inboundText ?? '', createdAt: Date.now() }
      yield* ctx.userState.set('draft', draft)
      return {
        saved: true,
        sent: false,
        message: `To: ${to}\nSubject: ${subject}\n\n${body}\n\nReply SEND EMAIL to send, or tell me what to change.`,
      }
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
    'Send the saved draft from the user\'s Gmail. It only works when the user\'s latest message is exactly "SEND EMAIL" and nothing else, and never in the same turn the draft was written. Never call it for any other message, however clear the intent. Takes no arguments: it sends exactly what draftEmail saved. Returns `message`: show it exactly as written.',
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
      // Echo exactly what went out, so any mismatch with the draft the user read is visible.
      return { sent: true, to: draft.to, message: `Sent to ${draft.to}.\nSubject: ${draft.subject}\n\n${draft.body}` }
    }),
})
