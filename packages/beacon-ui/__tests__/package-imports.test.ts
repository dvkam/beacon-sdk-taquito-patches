import { readFileSync } from 'node:fs'
import path from 'node:path'

// Reads the built package, like the i18n entrypoint test.
describe('imports of the built @ecadlabs/beacon-ui package', () => {
  const imports = (file: string, pattern: RegExp): string[] => {
    const code = readFileSync(path.resolve(__dirname, '../dist', file), 'utf8')

    return [...new Set([...code.matchAll(pattern)].map((match) => match[1] ?? ''))].sort()
  }

  // An app may send every import of react to its own copy, which can be React 17.
  it.each([
    ['esm/index.js', /\bimport\s*(?:[\w$*\s{},]+?from\s*)?["']([^"']+)["']/g],
    ['cjs/index.js', /\brequire\(["']([^"']+)["']\)/g]
  ])('%s takes the Beacon packages from the app and brings its own React', (file, pattern) => {
    expect(imports(file, pattern)).toEqual(['@ecadlabs/beacon-core', '@ecadlabs/beacon-types'])
  })
})
