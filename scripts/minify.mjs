import { readdir, stat } from 'fs/promises'
import { join } from 'path'
import { build } from 'esbuild'

const DIST_DIR = 'dist'

async function collectJsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectJsFiles(fullPath)))
    } else if (entry.name.endsWith('.js')) {
      files.push(fullPath)
    }
  }
  return files
}

async function minify() {
  const startTime = Date.now()
  const files = await collectJsFiles(DIST_DIR)

  console.log(`Minifying ${files.length} JS files...`)

  await Promise.all(
    files.map((file) =>
      build({
        entryPoints: [file],
        outfile: file,
        allowOverwrite: true,
        minify: true,
        keepNames: true,
        platform: 'node',
        target: 'node18',
      }),
    ),
  )

  const elapsed = Date.now() - startTime
  console.log(`Minified ${files.length} files in ${elapsed}ms`)
}

minify().catch((err) => {
  console.error('Minification failed:', err)
  process.exit(1)
})
