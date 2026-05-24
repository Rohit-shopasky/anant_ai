import fs from 'fs'
import path from 'path'

export function loadClassesFrom(dir: string): any[] {
  const result: any[] = []
  const files = fs.readdirSync(dir)

  files.forEach(file => {
    if (file.endsWith('.ts') || file.endsWith('.js')) {
      const modulePath = path.join(dir, file)
      const imported = require(modulePath)

      // Default export
      if (imported.default) {
        result.push(imported.default)
      }

      // Named exports
      Object.values(imported).forEach(v => {
        if (typeof v === 'function') {
          result.push(v)
        }
      })
    }
  })

  return result
}
