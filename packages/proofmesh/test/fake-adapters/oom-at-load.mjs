// Dies of the engine's heap limit while it loads the project, holding little resident memory: its sampled peak stays under the budget.
import readline from 'node:readline'
readline.createInterface({ input: process.stdin }).on('line', () => setTimeout(() => {
  process.stderr.write('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n')
  process.exit(134)
}, 300))
