/**
 * FLY-8342: the reply guard of a Lead on another machine. It has neither a
 * Bridge URL nor the master token, so it asks through `flywheel-comm lead-api`
 * (the Bridge's private entry) and answers like the local fetch would.
 */
import { execFile } from 'node:child_process'
import { resolveLeadTransport } from './chat-receipt-recorder'

export type RunLeadApi = (
  cli: string,
  args: string[],
  options: { env: Record<string, string | undefined>; signal: AbortSignal },
) => Promise<{ code: number | null; stdout: string; stderr: string }>

/** Rejects when the deadline kills the child; an exit code is an answer. */
export const runLeadApi: RunLeadApi = (cli, args, { env, signal }) =>
  new Promise((resolve, reject) => {
    execFile(
      'node',
      [cli, ...args],
      { env: env as NodeJS.ProcessEnv, signal, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => {
        if (signal.aborted) return reject(new Error('reply-guard deadline'))
        const code = error ? (error as { code?: unknown }).code : 0
        resolve({ code: typeof code === 'number' ? code : null, stdout, stderr })
      },
    )
  })

/** Stands in for `fetch`: the URL and headers are the local Lead's and unused. */
export function leadApiReplyGuard(
  env: Record<string, string | undefined>,
  run: RunLeadApi = runLeadApi,
) {
  return async (_url: string, init: { body: string; signal: AbortSignal }): Promise<Response> => {
    const cli = env.FLYWHEEL_COMM_CLI
    if (resolveLeadTransport(env) !== 'remote' || !cli) {
      throw new Error('remote Bridge credential or CLI unavailable')
    }
    const done = await run(
      cli,
      ['lead-api', 'POST', '/api/discord/reply-guard', '--data', init.body],
      { env, signal: init.signal },
    )
    if (done.code === 0) return new Response(done.stdout, { status: 200 })
    if (done.code === 22 && done.stderr.trim().split('\n').pop() === 'HTTP 404') {
      return new Response(null, { status: 404 })
    }
    throw new Error(`lead-api exit ${done.code ?? 'killed'}`)
  }
}
