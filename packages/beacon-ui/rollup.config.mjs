import { string } from 'rollup-plugin-string'
import postcss from 'rollup-plugin-postcss'
import typescript from 'rollup-plugin-typescript2'
import terser from '@rollup/plugin-terser'
import commonjs from '@rollup/plugin-commonjs'
import resolve from '@rollup/plugin-node-resolve'
import json from '@rollup/plugin-json'
import postcssImport from 'postcss-import'

const extensions = ['.js', '.jsx', '.ts', '.tsx']
// React stays inside the bundle, as in 4.9.0-ecad. An app that sends every import of react to
// its own copy (an alias, resolve.dedupe, overrides) may run React 17, which has neither
// react-dom/client nor useId.
const externalPackages = ['@ecadlabs/beacon-core', '@ecadlabs/beacon-types']
const isExternal = (id) => externalPackages.some((pkg) => id === pkg || id.startsWith(`${pkg}/`))

export default [
  {
    input: 'src/index.ts',
    external: isExternal,
    output: [
      {
        file: 'dist/cjs/index.js',
        format: 'cjs',
        externalLiveBindings: false,
        sourcemap: true
      },
      {
        file: 'dist/esm/index.js',
        format: 'esm',
        sourcemap: true
      }
    ],
    plugins: [
      resolve({ extensions }),
      commonjs(),
      // Add the string plugin to import CSS files as raw text
      string({
        include: './ui/**/aggregated.css'
      }),
      postcss({
        plugins: [postcssImport()],
        inject: false,
        minimize: true,
        sourceMap: true
      }),
      typescript({ tsconfig: 'tsconfig.build.json' }),
      terser(),
      json()
    ]
  }
]
