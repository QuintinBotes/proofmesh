import { pad } from 'left-pad-x'
import { paint } from 'color-x'

export function clean(s: string): string {
  return s.trim()
}

export function render(s: string): string {
  return pad(paint(clean(s)), 4)
}

export function main(): void {
  console.log(render(' x '))
}

main()
