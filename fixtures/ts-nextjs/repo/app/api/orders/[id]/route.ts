type Params = { params: { id: string } }

export async function GET(req: Request, { params }: Params) {
  return Response.json({ id: params.id })
}

export const DELETE = async (req: Request, { params }: Params) => {
  return new Response(null, { status: 204 })
}

export function helper() {
  return 1
}
