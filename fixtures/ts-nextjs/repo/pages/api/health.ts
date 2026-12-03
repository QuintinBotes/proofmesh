export default function handler(req: { method?: string }, res: { status(code: number): { json(body: unknown): void } }) {
  res.status(200).json({ ok: req.method === 'GET' })
}
