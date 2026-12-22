import { accessSync, constants, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export const platform = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`

// Why resolve from the driver: it imports its optional platform package as
// soon as it loads, before startup can handle a missing dependency.
export function postgresInstalled() {
  try {
    const driver = createRequire(import.meta.url).resolve('embedded-postgres')
    const entry = createRequire(driver).resolve(
      `@embedded-postgres/${platform}`,
    )
    accessSync(driver, constants.R_OK)
    accessSync(entry, constants.R_OK)
    // The pinned package exports paths relative to dist/index.js.
    return ['initdb', 'postgres'].every((name) => {
      const file = join(dirname(entry), '..', 'native', 'bin', name)
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    })
  } catch {
    return false
  }
}

export function missingPostgres(target: string) {
  return `Embedded Postgres unavailable. Reinstall nigel with optional dependencies including @embedded-postgres/${target}. Run nigel doctor, then retry nigel up with the same data folder.`
}
