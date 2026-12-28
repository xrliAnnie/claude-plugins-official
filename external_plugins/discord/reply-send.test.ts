import { describe, it, expect } from 'bun:test'
import { RateLimitError } from '@discordjs/rest'
import { buildChunkPayload, sendReplyChunks, shouldSilenceReplyPing, type SendPayload } from './reply-send'
import type { SendWithRetryOpts } from './retry'

// Immediate (no real wait) retry config for tests.
const fastRetry: SendWithRetryOpts = {
  maxRetries: 3,
  baseMs: 1,
  capMs: 1,
  sleep: async () => {},
  jitterRand: () => 0,
}

describe('buildChunkPayload', () => {

  it('keeps every founder-topic reply strict even when replyToMode would be off', () => {
    const opts = { files: [], reply_to: 'founder-topic', replyMode: 'all' as const, failIfNotExists: true }
    expect(buildChunkPayload(2, ['a', 'b', 'c'], opts).reply).toEqual({ messageReference: 'founder-topic', failIfNotExists: true })
  })
  const chunks = ['a', 'b', 'c']

  it('attaches files only to the first chunk', () => {
    const opts = { files: ['/x.png'], reply_to: undefined, replyMode: 'first' as const }
    expect(buildChunkPayload(0, chunks, opts).files).toEqual(['/x.png'])
    expect(buildChunkPayload(1, chunks, opts).files).toBeUndefined()
  })

  it('quote-replies on the first chunk only when replyMode=first', () => {
    const opts = { files: [], reply_to: 'm1', replyMode: 'first' as const }
    expect(buildChunkPayload(0, chunks, opts).reply).toEqual({
      messageReference: 'm1',
      failIfNotExists: false,
    })
    expect(buildChunkPayload(1, chunks, opts).reply).toBeUndefined()
  })

  it('quote-replies on every chunk when replyMode=all, never when off', () => {
    const all = { files: [], reply_to: 'm1', replyMode: 'all' as const }
    expect(buildChunkPayload(2, chunks, all).reply).toEqual({
      messageReference: 'm1',
      failIfNotExists: false,
    })
    const off = { files: [], reply_to: 'm1', replyMode: 'off' as const }
    expect(buildChunkPayload(0, chunks, off).reply).toBeUndefined()
  })
})

describe('sendReplyChunks', () => {
  it.each([0, 1])('stops without unreferenced fallback when the founder topic disappears after %s chunks', async delivered => {
    const seen: SendPayload[] = []
    await expect(sendReplyChunks(async payload => {
      seen.push(payload)
      if (seen.length > delivered) throw new Error('Unknown message reference')
      return { id: String(seen.length) }
    }, ['a', 'b', 'c'], { files: [], reply_to: 'founder-topic', replyMode: 'all', failIfNotExists: true }, fastRetry)).rejects.toThrow(`delivering ${delivered} of 3`)
    expect(seen.length).toBe(delivered + 1)
    expect(seen.every(payload => payload.reply?.messageReference === 'founder-topic' && payload.reply.failIfNotExists)).toBe(true)
  })
  const opts = { files: [], reply_to: undefined, replyMode: 'first' as const }

  it('sends every chunk once on success and returns ids', async () => {
    const seen: SendPayload[] = []
    let n = 0
    const ids = await sendReplyChunks(
      async p => { seen.push(p); return { id: `id${n++}` } },
      ['a', 'b', 'c'],
      opts,
      fastRetry,
    )
    expect(ids).toEqual(['id0', 'id1', 'id2'])
    expect(seen.map(p => p.content)).toEqual(['a', 'b', 'c'])
  })

  it('reports the exact payload and Discord-returned message to onSent', async () => {
    const callbacks: Array<{
      id: string
      payload: SendPayload
      sent: { id: string; reference: { messageId: string } }
    }> = []
    await sendReplyChunks(
      async payload => ({
        id: `sent-${payload.content}`,
        reference: { messageId: 'inbound-1' },
      }),
      ['answer'],
      { files: [], reply_to: 'inbound-1', replyMode: 'first' },
      fastRetry,
      (id, payload, sent) => callbacks.push({
        id,
        payload,
        sent: sent as { id: string; reference: { messageId: string } },
      }),
    )
    expect(callbacks).toEqual([{
      id: 'sent-answer',
      payload: {
        content: 'answer',
        reply: {
          messageReference: 'inbound-1',
          failIfNotExists: false,
        },
      },
      sent: {
        id: 'sent-answer',
        reference: { messageId: 'inbound-1' },
      },
    }])
  })

  it('awaits onSent for a referenced first chunk even when a later chunk fails', async () => {
    const settled: string[] = []
    await expect(sendReplyChunks(
      async payload => {
        if (payload.content === 'tail') throw { code: 'ETIMEDOUT' }
        return {
          id: 'reply-1',
          reference: { messageId: 'inbound-1' },
        }
      },
      ['referenced', 'tail'],
      { files: [], reply_to: 'inbound-1', replyMode: 'first' },
      { ...fastRetry, maxRetries: 0 },
      async (_id, _payload, sent) => {
        await Promise.resolve()
        if (sent.reference?.messageId) settled.push(sent.reference.messageId)
      },
    )).rejects.toThrow(/after delivering 1 of 2/)
    expect(settled).toEqual(['inbound-1'])
  })

  it('retries a transient failure within a chunk without duplicating earlier chunks', async () => {
    const sentContent: string[] = []
    let chunk1Attempts = 0
    const ids = await sendReplyChunks(
      async p => {
        if (p.content === 'b') {
          chunk1Attempts++
          if (chunk1Attempts < 2) throw { code: 'ECONNRESET' }
        }
        sentContent.push(p.content)
        return { id: p.content }
      },
      ['a', 'b'],
      opts,
      fastRetry,
    )
    // 'a' delivered exactly once even though 'b' had to retry.
    expect(sentContent.filter(c => c === 'a').length).toBe(1)
    expect(ids).toEqual(['a', 'b'])
  })

  it('does NOT re-send an already-delivered chunk when a later chunk exhausts retries', async () => {
    const delivered: string[] = []
    await expect(
      sendReplyChunks(
        async p => {
          if (p.content === 'b') throw { code: 'ETIMEDOUT' } // never succeeds
          delivered.push(p.content)
          return { id: p.content }
        },
        ['a', 'b', 'c'],
        opts,
        fastRetry,
      ),
    ).rejects.toThrow(
      /reply failed after delivering 1 of 3 chunk\(s\).*do NOT resend the full message; send only the remaining 2/s,
    )
    // 'a' sent exactly once; 'c' never attempted (loop stopped at the failed 'b').
    expect(delivered).toEqual(['a'])
  })

  it('omits the resend-guidance when nothing was delivered', async () => {
    await expect(
      sendReplyChunks(
        async () => { throw { status: 500 } },
        ['only'],
        opts,
        fastRetry,
      ),
    ).rejects.toThrow(/reply failed after delivering 0 of 1 chunk\(s\): .*\.$/)
  })

  it('does not retry a permanent error — fails fast', async () => {
    let calls = 0
    await expect(
      sendReplyChunks(
        async () => { calls++; throw { status: 403, code: 50013 } },
        ['x'],
        opts,
        fastRetry,
      ),
    ).rejects.toThrow(/reply failed after delivering 0 of 1/)
    expect(calls).toBe(1)
  })

  it('retries a real @discordjs/rest RateLimitError through the loop', async () => {
    let calls = 0
    const ids = await sendReplyChunks(
      async p => {
        calls++
        if (calls === 1) {
          throw new RateLimitError({
            timeToReset: 5,
            limit: 5,
            method: 'POST',
            hash: 'h',
            url: 'https://discord.com/api/v10/channels/1/messages',
            route: '/channels/:id/messages',
            majorParameter: '1',
            global: false,
            retryAfter: 5,
            sublimitTimeout: 0,
            scope: 'user',
          } as ConstructorParameters<typeof RateLimitError>[0])
        }
        return { id: p.content }
      },
      ['x'],
      opts,
      fastRetry,
    )
    expect(ids).toEqual(['x'])
    expect(calls).toBe(2)
  })
})

describe('FLY-8849 quoting the founder outside the ping list', () => {
  const founder = '400000000000000004'
  const base = {
    replyTo: 'm1',
    replyMode: 'first' as const,
    pingChannels: ['111111111111111111'],
    channelId: '222222222222222222',
    founderId: founder,
  }
  const reads: string[] = []
  const by = (author: string | undefined) => async (id: string) => {
    reads.push(id)
    return author
  }

  it('silences only a founder quote in a channel off the list', async () => {
    expect(await shouldSilenceReplyPing({ ...base, fetchAuthorId: by(founder) })).toBe(true)
    expect(await shouldSilenceReplyPing({ ...base, fetchAuthorId: by('555555555555555555') })).toBe(false)
    expect(await shouldSilenceReplyPing({ ...base, fetchAuthorId: by(undefined) })).toBe(false)
    expect(await shouldSilenceReplyPing({ ...base, fetchAuthorId: async () => { throw new Error('Unknown Message') } })).toBe(false)
  })

  it('does not even read the quoted message when nothing could be silenced', async () => {
    reads.length = 0
    for (const patch of [
      { pingChannels: undefined },
      { replyTo: undefined },
      { replyMode: 'off' as const },
      { channelId: '111111111111111111' },
      { channelId: null },
      { founderId: undefined },
    ])
      expect(await shouldSilenceReplyPing({ ...base, ...patch, fetchAuthorId: by(founder) })).toBe(false)
    expect(reads).toEqual([])
  })

  it('turns off the quoted-author ping only on chunks that quote, keeping typed mentions', () => {
    const opts = { files: [], reply_to: 'm1', replyMode: 'first' as const, silenceReplyPing: true }
    expect(buildChunkPayload(0, ['a', 'b'], opts)).toEqual({
      content: 'a',
      reply: { messageReference: 'm1', failIfNotExists: false },
      allowedMentions: { parse: ['users', 'roles', 'everyone'], repliedUser: false },
    })
    expect(buildChunkPayload(1, ['a', 'b'], opts)).toEqual({ content: 'b' })
    expect(buildChunkPayload(0, ['a'], { ...opts, silenceReplyPing: false })).toEqual({
      content: 'a',
      reply: { messageReference: 'm1', failIfNotExists: false },
    })
  })
})
