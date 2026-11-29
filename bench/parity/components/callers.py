"""Compare sealed calls with vue-tsc and svelte-check on disposable copies."""
import argparse
import io
import json
import re
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
REVISION = '1fc537b78cda287fa23c1129a815ad9455fd8106'
FUNCTION = re.compile(r'export function (use\w+)\(')
MARKER = '__ProofMeshCaller_'


def run(args, cwd=None):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout


def sample(project, framework):
    if framework == 'vitepress':
        files = sorted((project / 'theme-default/composables').glob('*.ts'))
        # Select the first ten by path and declaration order before reading either set of callers.
        return [(p.relative_to(project), match[1]) for p in files
                for match in FUNCTION.finditer(p.read_text())][:10]
    return [(Path('src/cart.ts'), 'useCart')]


def compiler_sites(project, framework, tools, targets):
    # A TypeScript this parameter is erased. Its unique constraint makes each actual
    # invocation a compiler diagnostic at the original callee, retaining return types.
    # Imports, mentions and calls on the returned object's other methods do not qualify.
    cmd = ([tools / '.bin/svelte-check', '--tsconfig', './tsconfig.json', '--output', 'machine']
           if framework == 'svelte' else [tools / '.bin/vue-tsc', '--noEmit', '--pretty', 'false'])
    pattern = (r'^\d+ ERROR "([^"]+)" (\d+):(\d+) "The \'this\' context .*?'
               if framework == 'svelte' else r'^(.+?)\((\d+),(\d+)\): error TS2684: .*?')
    diagnostic = re.compile(pattern + MARKER + r'(\w+): never;', re.MULTILINE)
    baseline = subprocess.run(cmd, cwd=project, capture_output=True, text=True)
    if baseline.returncode not in (0, 1, 2) or MARKER in baseline.stdout + baseline.stderr:
        raise RuntimeError('Unexpected compiler baseline: ' + baseline.stdout + baseline.stderr)
    results = {name: set() for _, name in targets}
    for file, name in targets:
        p = project / file
        text, count = re.subn(r'(export function ' + name + r'\()', r'\g<1>this: { ' + MARKER + name + ': never }, ', p.read_text())
        if count != 1:
            raise ValueError(f'Expected one declaration of {name} in {file}')
        p.write_text(text)
    checked = subprocess.run(cmd, cwd=project, capture_output=True, text=True)
    if checked.returncode not in (1, 2):
        raise RuntimeError(checked.stdout + checked.stderr)
    for file, line, col, name in diagnostic.findall(checked.stdout):
        if name in results:
            results[name].add((file, int(line), int(col)))
    if not all(results.values()):
        raise ValueError('Missing compiler witnesses: ' + str([n for n, sites in results.items() if not sites]))
    return results


def graph_sites(project, data, targets):
    cli = ['node', ROOT / 'packages/proofmesh/bin/proofmesh.mjs', '--data-dir', data]
    run([*cli, 'init'])
    run([*cli, 'repo', 'add', project, '--name', 'sample'])
    run([*cli, 'index', 'sample'])
    snapshot, = (data / 'snapshots').glob('*.db')
    sql = """select f.path, e.start_line, e.start_byte from assertion a
        join symbol s on s.id=a.target_id join file decl on decl.id=s.file_id
        join assertion_evidence ae on ae.assertion_id=a.id join evidence e on e.id=ae.evidence_id
        join file f on f.id=e.file_id where decl.path=? and s.name=? and s.kind='function'
        and a.type='calls' and a.resolution='resolved'"""
    results = {}
    with sqlite3.connect(snapshot.as_uri() + '?mode=ro', uri=True) as db:
        for file, name in targets:
            sites = set()
            for path, line, offset in db.execute(sql, (file.as_posix(), name)):
                prefix = (project / path).read_bytes()[:offset].rsplit(b'\n', 1)[-1].decode('utf8')
                sites.add((path, line, len(prefix.encode('utf-16-le')) // 2 + 1))
            results[name] = sites
    return results


def compare(framework, project, editable, tools, data):
    targets = sample(project, framework)
    if framework == 'vitepress' and len(targets) != 10:
        raise ValueError('Expected ten composables')
    actual = graph_sites(project, data, targets)
    if framework != 'svelte':
        names = json.dumps([(f.as_posix(), n) for f, n in targets])
        refs = run(['node', Path(__file__).with_name('vue-references.cjs'), tools, editable, names])
        native = {name: set() for _, name in targets}
        for name, file, line, col in json.loads(refs):
            native[name].add((file, line, col))
    expected = compiler_sites(editable, framework, tools, targets)
    if framework != 'svelte' and native != expected:
        raise ValueError(f'Vue checker references and vue-tsc call diagnostics differ: {native} vs {expected}')
    ok = True
    for file, name in targets:
        got, want = actual[name], expected[name]
        matches = len(got & want)
        precision, recall = matches / len(got) if got else 0, matches / len(want)
        print(f'{framework} {file}#{name}  {matches}/{len(want)} sites  precision={precision:.2%} recall={recall:.2%}')
        for label, sites in [('missing', want - got), ('extra', got - want)]:
            for path, line, col in sorted(sites):
                print(f'  {label} {path}:{line}:{col}')
        ok &= min(precision, recall) >= .95
    return ok


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--vitepress', type=Path, required=True, help='Local checkout containing the pinned revision')
    parser.add_argument('--node-modules', type=Path, required=True, help='Benchmark compiler dependencies')
    args = parser.parse_args()
    tools = args.node_modules.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix='component-callers-') as directory:
        work = Path(directory)
        archive = subprocess.check_output(['git', '-C', args.vitepress, 'archive', REVISION, 'tsconfig.json', 'src/client'])
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            tar.extractall(work / 'vitepress', filter='data')
        upstream = work / 'vitepress/src/client'
        shutil.copytree(work / 'vitepress', work / 'checker')
        (work / 'checker/node_modules').symlink_to(tools, target_is_directory=True)
        ok = compare('vitepress', upstream, work / 'checker/src/client', tools, work / 'vp-data')
        for name in ['vue', 'svelte']:
            project = ROOT / 'fixtures' / ('ts-' + name) / 'repo'
            editable = work / name
            shutil.copytree(project, editable)
            (editable / 'node_modules').symlink_to(tools, target_is_directory=True)
            ok &= compare(name, project, editable, tools, work / (name + '-data'))
    return 0 if ok else 1


if __name__ == '__main__':
    raise SystemExit(main())
