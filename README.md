# InReach

Text a name and a company. InReach finds their work email, helps you fill a short template, and sends the email from your own Gmail. It sends only when you text exactly `SEND EMAIL`.

Tagline: Take people out of reach and put them in reach.

It replaces the reach that LinkedIn Premium and InMail sell. It does the first message only. You continue the conversation in your own inbox.

## How it works

```mermaid
sequenceDiagram
  participant U as You (iMessage)
  participant K as Keiki agent
  participant M as Monid (ContactOut)
  participant C as Composio
  participant G as Your Gmail
  U->>K: Email Jane Doe at Example University
  K->>M: find work email
  M-->>K: jane.doe@example.edu
  K->>C: is Gmail connected? (one read-only check)
  C-->>K: yes, or a sign-in link
  K-->>U: menu: 1 to 4 (conversation, advice, pitch, intro)
  U->>K: 2
  K-->>U: blanks to fill (who you are, your question, your name)
  U->>K: your answers
  K-->>U: draft, "Reply SEND EMAIL to send"
  U->>K: SEND EMAIL
  K->>C: send from your Gmail
  C->>G: message sent
  K-->>U: Sent to jane.doe@example.edu
```

## The send gate

The model cannot send an email on its own. `sendEmail` takes no arguments and checks these in code, not in the prompt:

- Your whole latest message must be exactly `SEND EMAIL`. Case, spacing and a trailing `.` or `!` are ignored. "send", "yes" and "SEND EMAIL please" do nothing.
- It cannot send in the same turn the draft was written.
- A draft expires after 30 minutes.
- The recipient must come from the email lookup or be typed by you. The model cannot choose an address.
- One email per address per 10 minutes.
- It sends exactly the saved draft.

## Setup

1. Install Bun, then `bun install`.
2. Copy `.env.example` to `.env` and fill in `KEIKI_API_KEY`, `MONID_API_KEY` and `COMPOSIO_API_KEY`. Never commit `.env`.
3. Fund a Monid wallet (a found email costs about $0.12).
4. Use a Keiki plan that can run agents. Run `bun run sync`.
5. Open the agent page on Keiki, copy the shared iMessage number and the agent's join code, and text the code to the number first.
6. The first email asks you to connect Gmail through a Composio sign-in link. Tick the Gmail read and send box, then text `done`.

## Files

| File | What it does |
| --- | --- |
| `src/agent.ts` | Agent config, system prompt, templates, sync |
| `src/tools.ts` | `findEmail`, `background`, `connectGmail`, `draftEmail`, `sendEmail` |
| `src/composio.ts` | Gmail connect links, connection check, tool execution |
| `src/monid.ts` | Runs a Monid endpoint and handles slow runs |

Tools run on Keiki's cloud, so both keys are passed as Keiki secrets and read with `ctx.secrets`.

## Monid endpoints

| Endpoint | Used for | Cost |
| --- | --- | --- |
| `contactout /v1/people/enrich/work-email` | Find a work email from a name and company, domain or LinkedIn URL | $0.02 per match, plus $0.10 when a work email is returned. A miss is free. |
| `exa /search` | Optional web search for facts to personalise a draft | about $0.004 |

## Tested

- The full flow on the Keiki iMessage line: lookup, menu, template, draft, edit, refusal of "yes", "send", "send email please" and "SEND EMAIL now", then a real send to the author's own address.
- Gmail afterwards showed one sent message, and none to the lookup test address.
- A made-up name returns no match and asks for a LinkedIn link.
- Replies took 3 to 16 seconds.

## Known limits

- **Gmail only.** It uses Composio's Gmail connection. Outlook, Yahoo and iCloud are not supported.
- **Email lookup is imperfect.** On five university professors with published emails, it returned a usable work email for two and an exact match for one. A miss is free and the agent asks for a LinkedIn link. Corporate lookups are untested at scale.
- **Consent screen.** Google's screen is branded Composio and lists extra items such as date of birth. Only the Gmail read and send box is needed. If someone skips it, Composio still reports a successful connection, so InReach runs a read-only Gmail check, detects the refusal, and sends a fresh link. This was tested with a second Google account, including the retry.
- **First message only.** No reply tracking and no follow-ups. Continue in your inbox.
- **Shared number.** Keiki's shared line lets the agent reply only after you message it, so it cannot text you first.
- **One email at a time.** No lists and no bulk sending. Honor any "don't contact me".
