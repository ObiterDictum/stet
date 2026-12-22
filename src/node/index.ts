import {
  copyFile,
  constants,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import type { LibraryFiles } from '../library-files'

export {
  findComputerKeys,
  type CommandResult,
  type RunCommand,
} from './computer-keys'

/** Where every app on this computer finds the same library. */
export function defaultLibraryFolder(): string {
  return process.env.STET_LIBRARY || join(homedir(), '.stet')
}

const codeOf = (error: unknown) =>
  (error as { readonly code?: unknown } | null)?.code

/** Some file systems, such as that of many USB sticks, have no links. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'])

/** Keeps a library in a folder that only this user can open. */
export function createFolderFiles(folder: string): LibraryFiles {
  const at = (path: string) => join(folder, ...path.split('/'))

  /** Written whole and to the disk under another name first. */
  async function prepare(path: string, content: Uint8Array): Promise<string> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${crypto.randomUUID()}.part`
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(content)
      await file.sync()
    } finally {
      await file.close()
    }
    return temporary
  }

  return {
    async read(path) {
      try {
        return new Uint8Array(await readFile(at(path)))
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return null
        throw error
      }
    },

    async list(path) {
      try {
        return await readdir(at(path))
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return []
        throw error
      }
    },

    async create(path, content) {
      const target = at(path)
      const temporary = await prepare(target, content)
      try {
        // Unlike a rename, neither of these replaces a file that is there. A
        // copy may be cut short by a crash, and then shows up as damaged.
        await link(temporary, target).catch(async (error: unknown) => {
          if (!NO_LINKS.has(String(codeOf(error)))) throw error
          await copyFile(temporary, target, constants.COPYFILE_EXCL)
        })
        return true
      } catch (error) {
        if (codeOf(error) === 'EEXIST') return false
        throw error
      } finally {
        await rm(temporary, { force: true })
      }
    },

    async replace(path, content) {
      const target = at(path)
      const temporary = await prepare(target, content)
      try {
        await rename(temporary, target)
      } catch (error) {
        await rm(temporary, { force: true })
        throw error
      }
    },

    async remove(path) {
      // Moved away first, so that nobody finds it half removed.
      const away = join(folder, 'removed', crypto.randomUUID())
      await mkdir(dirname(away), { recursive: true, mode: 0o700 })
      try {
        await rename(at(path), away)
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return
        throw error
      }
      await rm(away, { recursive: true, force: true })
    },
  }
}
