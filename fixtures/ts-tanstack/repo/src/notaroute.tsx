declare function createFileRoute(p: string): (o: object) => object
export const Route = createFileRoute('/local')({})
