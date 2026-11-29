// Use the same Volar program and Vue plugin as vue-tsc to resolve calls on the original project.
const path = require('node:path')
const { createRequire } = require('node:module')
const [modules, root, targets] = process.argv.slice(2)
const load = createRequire(path.resolve(modules, '../package.json'))
const ts = load('typescript')
const vue = load('@vue/language-core')
const { proxyCreateProgram } = load('@volar/typescript/lib/node/proxyCreateProgram')
const configPath = path.join(root, 'tsconfig.json')
const { vueOptions } = vue.createParsedCommandLine(ts, ts.sys, configPath)
const config = ts.parseJsonSourceFileConfigFileContent(ts.readJsonConfigFile(configPath, ts.sys.readFile), ts.sys,
  root, {}, configPath, undefined, [{ extension: '.vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }])
const selected = new Map(JSON.parse(targets).map(([file, name]) => [path.join(root, file) + '#' + name, name]))
const results = []
let language
const createProgram = proxyCreateProgram(ts, ts.createProgram, () => ({
  languagePlugins: [vue.createVueLanguagePlugin(ts, config.options, vueOptions, id => id)],
  setup(value) { language = value }
}))
const program = createProgram({ rootNames: config.fileNames, options: config.options, host: ts.createCompilerHost(config.options) })
const checker = program.getTypeChecker()

for (const file of program.getSourceFiles()) {
  const relative = path.relative(root, file.fileName)
  if (file.isDeclarationFile || relative.startsWith('..') || relative.split(path.sep).includes('node_modules')) continue
  const script = language.scripts.get(file.fileName)
  const service = script?.generated?.languagePlugin.typescript?.getServiceScript(script.generated.root)
  const map = service && language.maps.get(service.code, script)
  const leading = service && !service.preventLeadingOffset ? script.snapshot.getLength() : 0
  const original = service && ts.getLineStarts(ts.createSourceFile(file.fileName,
    script.snapshot.getText(0, script.snapshot.getLength()), ts.ScriptTarget.Latest))

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const decl = checker.getResolvedSignature(node)?.declaration
      const name = decl?.name && selected.get(decl.getSourceFile().fileName + '#' + decl.name.getText(decl.getSourceFile()))
      if (name) {
        const start = node.expression.getStart(file)
        const mapped = map ? map.toSourceLocation(start - leading).next().value?.[0] : start
        if (mapped === undefined) throw Error('Unmapped reference to ' + name + ' in ' + relative)
        const pos = original ? ts.computeLineAndCharacterOfPosition(original, mapped) : file.getLineAndCharacterOfPosition(mapped)
        results.push([name, relative, pos.line + 1, pos.character + 1])
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
}
console.log(JSON.stringify(results))
