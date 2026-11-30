// The leak check of the description-to-code class (#248, FR2203): a description may not share an identifier word with any of its
// targets. A word is a run of letters of a qualified name split at camelCase and non-letters (`SubjectTopoligicalSorter.toposort` is
// subject, topoligical, sorter, toposort); two words are the same when their stems are, a stem being the lower-cased word with one ending
// removed (ing, ion, er, ed, es, s, ly, e), so `loader` and `load`, `creation` and `create` match. Words under four letters are ignored.
export const MIN = 4
const ENDINGS = ['ings', 'ing', 'ions', 'ion', 'ers', 'er', 'ed', 'es', 's', 'ly', 'e']

export const stem = (word) => {
  const w = word.toLowerCase()
  const e = ENDINGS.find((x) => w.endsWith(x) && w.length - x.length >= MIN - 1)
  return e ? w.slice(0, -e.length) : w
}

/** The words of a name or a piece of prose, camelCase split, of at least MIN letters. */
export const words = (text) => (text.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? []).filter((w) => w.length >= MIN)

/** The words of the description that share a stem with a word of one of the targets' qualified names; empty when none leaks. */
export function leaks(description, truth) {
  const target = new Set(truth.flatMap(([, qname]) => words(qname)).map(stem))
  return [...new Set(words(description).filter((w) => target.has(stem(w))).map((w) => w.toLowerCase()))]
}
