import { TrackerRefusalError } from './errors'

/** The little a library needs of wherever it is kept. Paths use `/`. */
export interface LibraryFiles {
  /** `null` if there is no such file. */
  read(path: string): Promise<Uint8Array | null>
  /** The names in a folder. None if there is no such folder. */
  list(folder: string): Promise<readonly string[]>
  /**
   * Adds a file, or returns `false` if there is one already. Of several at
   * once only one may succeed, and nobody may ever see half of the file.
   */
  create(path: string, content: Uint8Array): Promise<boolean>
  /** Adds or replaces a file. Nobody may ever see half of it. */
  replace(path: string, content: Uint8Array): Promise<void>
  /** Removes a file, or a folder and all it holds, if it is there. */
  remove(path: string): Promise<void>
}

/** Keeps files in memory, for trying things out and for tests. */
export function createMemoryFiles(): LibraryFiles {
  const files = new Map<string, Uint8Array>()
  return {
    async read(path) {
      const content = files.get(path)
      return content ? new Uint8Array(content) : null
    },
    async list(folder) {
      const names = [...files.keys()]
        .filter((path) => path.startsWith(`${folder}/`))
        .map((path) => path.slice(folder.length + 1).split('/')[0]!)
      return [...new Set(names)]
    },
    async create(path, content) {
      if (files.has(path)) return false
      files.set(path, new Uint8Array(content))
      return true
    },
    async replace(path, content) {
      files.set(path, new Uint8Array(content))
    },
    async remove(removed) {
      for (const path of files.keys()) {
        if (path === removed || path.startsWith(`${removed}/`)) {
          files.delete(path)
        }
      }
    },
  }
}

export const encodeRecord = (value: unknown) =>
  new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`)

export function damaged(path: string): TrackerRefusalError {
  return new TrackerRefusalError(
    'integrity_mismatch',
    `${path} in the library is missing or damaged.`,
  )
}
