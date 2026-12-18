const BASE = 'https://api.monid.ai/v1'
const POLL_MS = 2_000
const MAX_POLLS = 30

interface Run {
  runId?: string
  status?: string
  output?: unknown
  providerResponse?: { httpStatus?: number }
  message?: string
}

const call = async (apiKey: string, path: string, body?: unknown) => {
  const res = await fetch(`${BASE}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const run = (await res.json().catch(() => ({}))) as Run
  return { status: res.status, ok: res.ok, run }
}

const output = (run: Run) => {
  const http = run.providerResponse?.httpStatus
  if (http !== undefined && http >= 400) throw new Error(`Monid provider returned HTTP ${http}`)
  return run.output
}

export async function monidRun(
  apiKey: string,
  provider: string,
  endpoint: string,
  input: Record<string, unknown>,
  maxPolls = MAX_POLLS,
): Promise<unknown> {
  const first = await call(apiKey, '/run', { provider, endpoint, input })
  if (!first.ok) throw new Error(`Monid run failed: HTTP ${first.status} ${first.run.message ?? ''}`)

  if (first.status !== 202) {
    if (first.run.status !== 'COMPLETED') throw new Error(`Monid run ${first.run.status ?? 'failed'}`)
    return output(first.run)
  }

  const { runId } = first.run
  if (!runId) throw new Error('Monid returned 202 without a runId')

  for (let i = 0; i < maxPolls; i++) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    const poll = await call(apiKey, `/runs/${encodeURIComponent(runId)}`)
    if (!poll.ok) throw new Error(`Monid poll failed: HTTP ${poll.status}`)
    if (poll.run.status === 'COMPLETED') return output(poll.run)
    if (['FAILED', 'BLOCKED', 'STOPPED', 'TIMED_OUT'].includes(poll.run.status ?? '')) {
      throw new Error(`Monid run ${poll.run.status}`)
    }
  }
  throw new Error(`Monid run ${runId} timed out after ${(maxPolls * POLL_MS) / 1000}s`)
}
