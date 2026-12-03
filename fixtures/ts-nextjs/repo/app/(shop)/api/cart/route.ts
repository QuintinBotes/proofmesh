async function addToCart(req: Request) {
  return Response.json(await req.json())
}

export { addToCart as POST }
