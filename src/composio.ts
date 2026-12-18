const BASE = 'https://backend.composio.dev/api/v3.1'

const call = async <T>(apiKey: string, path: string, body?: unknown): Promise<T> => {
  const res = await fetch(`${BASE}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`Composio HTTP ${res.status}: ${text.slice(0, 200)}`)
  return JSON.parse(text) as T
}

/** The Composio user for a conversation. The phone key comes from Keiki, never from the model. */
export const composioUser = (phone: string) => `inreach_${phone}`

/** The user's active Gmail connection, or null if they have not connected one. */
export async function activeGmailAccount(apiKey: string, userId: string): Promise<string | null> {
  const out = await call<{ items?: { id: string; status?: string; created_at?: string }[] }>(
    apiKey,
    `/connected_accounts?user_ids=${encodeURIComponent(userId)}&toolkit_slugs=gmail&statuses=ACTIVE`,
  )
  // A retried sign-in adds a second connection; the newest one is the one with the fresh permissions.
  const newest = [...(out.items ?? [])].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0]
  return newest?.id ?? null
}

/** A one-time link where the user signs in to Google. */
export async function gmailConnectLink(apiKey: string, userId: string): Promise<string> {
  const session = await call<{ session_id: string }>(apiKey, '/tool_router/session', {
    user_id: userId,
    toolkits: { enable: ['gmail'] },
  })
  const link = await call<{ redirect_url: string }>(apiKey, `/tool_router/session/${session.session_id}/link`, {
    toolkit: 'gmail',
  })
  return link.redirect_url
}

export async function composioExecute<T>(
  apiKey: string,
  userId: string,
  accountId: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<T> {
  const out = await call<{ data?: T; successful?: boolean; error?: string | null }>(
    apiKey,
    `/tools/execute/${tool}`,
    { user_id: userId, connected_account_id: accountId, arguments: args },
  )
  if (out.successful === false) throw new Error(`Composio ${tool} failed: ${out.error ?? 'unknown error'}`)
  return out.data as T
}
