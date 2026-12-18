# InReach

Text a LinkedIn link (or a name and company). InReach finds their work email, helps you write a short email from the facts you give it, and sends the email from your own Gmail. It sends only when you text exactly `SEND EMAIL`.

Tagline: Take people out of reach and put them in reach.

It replaces the reach that LinkedIn Premium and InMail sell. It does the first message only. You continue the conversation in your own inbox.

## How it works

```mermaid
sequenceDiagram
  participant U as You (iMessage)
  participant K as Keiki agent
  participant M as Monid (free lookup, Apollo)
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

## Next-step menu

After a lookup and after each extra-info reply, code appends a numbered menu (company, funding, profile, web, another source, write the email). Profile and web replies are formatted by code, not summarized by the model.

## Deterministic parts

Tool results carry a ready-made `message` that the agent shows verbatim. Code writes the lookup summary, the menus, the saved draft shown back to the user, and the sent confirmation, which echoes the exact subject and body. The model writes the whole email from what the user told it, guided by the prompt (greeting, sign-off, under 120 words, only the user's facts). Code only checks the recipient, saves exactly what it is given, and shows that saved text back. The user reads the draft before sending, which is the main check against invented details.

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
3. Fund a Monid wallet (a lookup costs at most about $0.03).
4. Use a Keiki plan that can run agents. Run `bun run sync`.
5. Open the agent page on Keiki, copy the shared iMessage number and the agent's join code, and text the code to the number first.
6. The first email asks you to connect Gmail through a Composio sign-in link. Tick the Gmail read and send box, then text `done`.

## Files

| File | What it does |
| --- | --- |
| `src/agent.ts` | Agent config, system prompt, sync |
| `src/tools.ts` | `findEmail`, `background`, `connectGmail`, `draftEmail`, `sendEmail` |
| `src/composio.ts` | Gmail connect links, connection check, tool execution |
| `src/monid.ts` | Runs a Monid endpoint and handles slow runs |

Tools run on Keiki's cloud, so both keys are passed as Keiki secrets and read with `ctx.secrets`.

## Monid endpoints

| Endpoint | Used for | Cost |
| --- | --- | --- |
| `sft /free/people/enrich` | Free work-email lookup (needs a company domain or LinkedIn URL) | free, 30 a day per workspace, can take about a minute |
| `apollo /people/match` | Third email source. Its `email_status` is the verification the user sees | $0.026 |
| `apollo /organizations/enrich` | "company" and "funding" extra info, only when the user asks | $0.026 |
| `sft /free/linkedin/enrich` | "profile" extra info, only when the user asks | free |
| `exa /search` | "web" extra info, only when the user asks | about $0.004 |

`findEmail` starts both email sources at once. If Apollo returns a verified address it answers right away; otherwise it waits for the free lookup, which can take about a minute. It tells the user the verified status and any other address a source returned. Apollo's `email_status` is the verification. ContactOut was removed: it was 86% of test spend, and its `/v1/email/verify` returned "out of credits".

## LinkedIn first

A LinkedIn link matches best, so `findEmail` refuses a name-only lookup until the user texts exactly `NO LINKEDIN`. Code checks it, not the model. A refusal does not use up a lookup.

## Demo budget

The demo runs on a limited budget funded by the author. Each person gets 5 lookups and 10 extra-info requests, counted per phone number in code. Only people given the agent's join code can use it.

## Tested

- The full flow on the Keiki iMessage line: lookup, menus, draft, edit, refusal of "yes", "send", "send email please" and "SEND EMAIL now", then a real send to the author's own address.
- Gmail afterwards showed one sent message, and none to the lookup test address.
- A made-up name returns no match and asks for a LinkedIn link.
- Replies took 3 to 16 seconds.

## Known limits

- **Gmail only.** It uses Composio's Gmail connection. Outlook, Yahoo and iCloud are not supported.
- **Drafts expire after 30 minutes.** If `SEND EMAIL` does not send, text "show me the draft again", then `SEND EMAIL`.
- **No email is guaranteed.** Lookups use Monid's free lookup and Apollo. When both miss, the agent says so and suggests another link or a name search.
- **Hit rate is not measured.** An early test used ContactOut, which is no longer in the agent. The current free lookup plus Apollo setup has been checked on a handful of lookups, not at scale.
- **Consent screen.** Google's screen is branded Composio and lists extra items such as date of birth. Only the Gmail read and send box is needed. If someone skips it, Composio still reports a successful connection, so InReach runs a read-only Gmail check, detects the refusal, and sends a fresh link. This was tested with a second Google account, including the retry.
- **First message only.** No reply tracking and no follow-ups. Continue in your inbox.
- **Shared number.** Keiki's shared line lets the agent reply only after you message it, so it cannot text you first.
- **One email at a time.** No lists and no bulk sending. Honor any "don't contact me".
