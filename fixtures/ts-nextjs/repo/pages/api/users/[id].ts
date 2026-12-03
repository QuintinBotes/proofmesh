type Res = { status(code: number): { json(body: unknown): void } }

function user(req: { query: { id?: string } }, res: Res) {
  res.status(200).json({ id: req.query.id })
}

export default user
