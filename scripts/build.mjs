#!/usr/bin/env bun
import { rmSync } from 'node:fs'
import { rollup } from 'rollup'
import { dts } from 'rollup-plugin-dts'

const ENTRIES = {
  index: 'src/index.ts',
  docx: 'src/formats/docx/index.ts',
  markdown: 'src/formats/markdown/index.ts',
  node: 'src/node/index.ts',
  react: 'src/react/index.ts',
}
const external = [/^node:/, '@scribo/ooxml', 'fflate', 'react', 'zod']

rmSync('dist', { recursive: true, force: true })

// Rollup keeps what the entries share in one place, so that an error thrown by
// one is recognised by another.
const typescript = new Bun.Transpiler({ loader: 'ts', target: 'browser' })
const code = await rollup({
  input: ENTRIES,
  external,
  plugins: [
    {
      name: 'typescript',
      resolveId(name, importer) {
        if (!importer || !name.startsWith('.')) return null
        return Bun.resolveSync(name, importer.replace(/[^/]+$/, ''))
      },
      transform: (text) => ({
        code: typescript.transformSync(text),
        map: null,
      }),
    },
  ],
})
await code.write({ dir: 'dist', chunkFileNames: 'shared-[hash].js' })

const types = await rollup({ input: ENTRIES, external, plugins: [dts()] })
await types.write({ dir: 'dist', chunkFileNames: 'shared-[hash].d.ts' })
