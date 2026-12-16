type Transcript = { text: string; duration?: number; language?: string; segments?: unknown[] }
export interface TranscriptStats {
  durationSeconds?: number
  outputChars?: number
  streaming: boolean
}

function normalize(value: unknown, stats: TranscriptStats): Transcript {
  if (!value || typeof value !== 'object' || !('text' in value) || typeof value.text !== 'string')
    throw new Error('Invalid ASR response')
  const { text, duration, language, segments } = value as Transcript
  stats.outputChars = Array.from(text).length
  if (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0)
    stats.durationSeconds = duration
  return {
    text,
    duration: stats.durationSeconds,
    language: typeof language === 'string' ? language : undefined,
    segments: Array.isArray(segments) ? segments : undefined,
  }
}

function events(stats: TranscriptStats, done: (t: Transcript) => void) {
  let buffer = '',
    text = '',
    completed = false
  const encoder = new TextEncoder()
  return new TransformStream<string, Uint8Array>({
    transform(chunk, controller) {
      buffer += chunk
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const data = frame
          .split(/\r?\n/)
          .filter((s) => s.startsWith('data:'))
          .map((s) => s.slice(5).trimStart())
          .join('\n')
        if (!data || data.trim() === '[DONE]' || completed) continue
        const item = JSON.parse(data)
        if (item.type === 'transcript.text.delta' && typeof item.delta === 'string') {
          text += item.delta
          controller.enqueue(
            encoder.encode(
              'data: ' + JSON.stringify({ type: item.type, delta: item.delta }) + '\n\n',
            ),
          )
        } else if (item.type === 'transcript.text.done') {
          const result = normalize({ ...item, text: item.text ?? text }, stats)
          controller.enqueue(
            encoder.encode(
              'data: ' + JSON.stringify({ type: item.type, text: result.text }) + '\n\n',
            ),
          )
          done(result)
          completed = true
        } else if (item.error || item.type === 'error')
          throw new Error('ASR upstream stream failed')
      }
    },
    flush() {
      if (!completed) throw new Error('Incomplete ASR response')
    },
  })
}

export async function transcriptionResponse(
  response: Response,
  format: string | undefined,
  streaming: boolean,
  stats: TranscriptStats,
) {
  const mime = response.headers.get('content-type')?.toLowerCase() ?? ''
  const headers = new Headers(response.headers)
  for (const name of [
    'content-length',
    'content-encoding',
    'etag',
    'content-disposition',
    'transfer-encoding',
  ])
    headers.delete(name)
  const eventStream = mime.includes('text/event-stream')
  if (streaming) headers.set('content-type', 'text/event-stream; charset=utf-8')
  let transcript: Transcript | undefined
  if (eventStream && response.body) {
    const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(
      events(stats, (value) => {
        transcript = value
      }),
    )
    if (streaming) return new Response(stream, { headers })
    await stream.pipeTo(new WritableStream())
  }
  const result =
    transcript ??
    normalize(
      !eventStream && mime.startsWith('text/plain')
        ? { text: await response.text() }
        : await response.json(),
      stats,
    )
  if (streaming)
    return new Response(
      'data: ' + JSON.stringify({ type: 'transcript.text.done', text: result.text }) + '\n\n',
      { headers },
    )
  if (format === 'text') {
    headers.set('content-type', 'text/plain; charset=utf-8')
    return new Response(result.text, { headers })
  }
  headers.set('content-type', 'application/json')
  return Response.json(format === 'verbose_json' ? result : { text: result.text }, { headers })
}
