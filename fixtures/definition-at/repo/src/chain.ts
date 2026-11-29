class First { next() { return new Second() } }
class Second { next() { return 42 } }
export function chain(x: First) {
  /* café */ return x.next().next()
}
