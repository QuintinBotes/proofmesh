import zlib from 'node:zlib'

/** A snapshot's Galaxy address (FR1453) with its snapshot id and area left out, so the tables name each route once. */
export const route = (pathname) => pathname.replace(/^(\/api\/v1\/galaxy\/v\d+\/)[\w-]+(\/\d+)?$/, (_, base, area) => `${base}:snapshot${area ? '/:area' : ''}`)

async function responseBytes(page, res, type) {
  const sizes = await res.request().sizes().catch(() => null)
  const transferred = sizes && sizes.responseBodySize + sizes.responseHeadersSize
  const encoding = res.headers()['content-encoding'] ?? 'identity'
  const row = { url: route(new URL(res.url()).pathname), type, encoding, transferred }
  const body = await res.body().catch(() => null)
  if (body) return { ...row, raw: body.length, gzip: zlib.gzipSync(body).length }
  // Chromium can evict large bodies. Resource Timing still has the decoded size of the original response.
  const raw = await page.evaluate((url) => performance.getEntriesByName(url).at(-1)?.decodedBodySize ?? null, res.url()).catch(() => null)
  return { ...row, raw, gzip: type === 'api' && encoding === 'gzip' ? sizes?.responseBodySize ?? null : null }
}

export function collectLoadBytes(page, origin) {
  const pending = []
  const collect = (res) => {
    const u = new URL(res.url())
    if (u.origin !== origin) return
    const type = res.request().resourceType()
    const kind = type === 'script' || type === 'stylesheet' ? type : u.pathname.startsWith('/api/') ? 'api' : null
    if (kind) pending.push(responseBytes(page, res, kind))
  }
  page.on('response', collect)
  return async () => {
    page.off('response', collect)
    const rows = await Promise.all(pending)
    for (const row of rows) {
      if (row.gzip !== null || !/^\/assets\/[\w.-]+-[\w-]+\.(js|css)$/.test(row.url)) continue
      // Chromium sometimes withholds worker bodies. Read the same immutable asset outside the measured page
      // once the load is finished. Its transferred bytes still come from the original browser request.
      const res = await page.request.get(origin + row.url, { headers: { 'Accept-Encoding': 'identity' }, maxRedirects: 0 }).catch(() => null)
      if (!res) continue
      try {
        if (res.status() !== 200) continue
        const body = await res.body().catch(() => null)
        if (!body) continue
        if (row.raw !== null && row.raw !== body.length) continue
        row.raw = body.length
        row.gzip = zlib.gzipSync(body).length
      } finally { await res.dispose() }
    }
    return rows
  }
}
