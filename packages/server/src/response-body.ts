/** An outside answer's body as text, or undefined once it passes `limit` bytes. */
export async function readResponseText(res: Response, limit: number): Promise<string | undefined> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel()
    return undefined
  }
  if (res.body === null) return ''
  const reader = res.body.getReader()
  let buf = Buffer.alloc(0)
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const next = size + value.byteLength
    if (next > limit) {
      await reader.cancel()
      return undefined
    }
    if (buf.byteLength < next) {
      const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(next, buf.byteLength * 2 || next)))
      if (size > 0) buf.copy(grown, 0, 0, size)
      buf = grown
    }
    buf.set(value, size)
    size = next
  }
  return buf.subarray(0, size).toString('utf8')
}
