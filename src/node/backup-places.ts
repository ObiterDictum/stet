import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import type { BackupPlaces } from '../backup'
import { TrackerRefusalError } from '../errors'
import { createFolderFiles } from './folder-files'

const foldersIn = async (folder: string): Promise<string[]> =>
  (await readdir(folder, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map(({ name }) => name)

function refuse(reason: string): never {
  throw new TrackerRefusalError('backup_unavailable', reason)
}

/** Folders on this computer, its drives and whatever it syncs. */
export function createBackupPlaces(libraryFolder: string): BackupPlaces {
  return {
    async check(folder) {
      if (!isAbsolute(folder)) refuse('Give the whole path of the folder.')
      const about = await stat(folder).catch(() => null)
      if (!about?.isDirectory()) refuse('That folder is not there.')
      const inside = relative(resolve(libraryFolder), resolve(folder))
      if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) {
        refuse('A backup has to be kept outside the library.')
      }
      const probe = join(folder, `Stet test ${crypto.randomUUID()}`)
      try {
        await mkdir(probe)
        await rm(probe, { recursive: true })
      } catch {
        refuse('Nothing can be saved in that folder.')
      }
    },
    list: async (folder) => (isAbsolute(folder) ? foldersIn(folder) : []),
    open: (folder, name) => createFolderFiles(join(folder, name)),
  }
}

/**
 * Folders that a backup is likely to be wanted in: synced folders and drives
 * that are connected. There may be none, or others that this does not know of.
 */
export async function suggestBackupFolders(): Promise<readonly string[]> {
  const home = homedir()
  const within = async (folder: string) =>
    (await foldersIn(folder)).map((name) => join(folder, name))
  const synced = (await within(home)).filter((path) =>
    /^(OneDrive|Dropbox|Google Drive|Nextcloud|iCloudDrive|Box)\b/.test(
      relative(home, path),
    ),
  )
  const others: string[] = []
  if (process.platform === 'darwin') {
    synced.push(...(await within(join(home, 'Library/CloudStorage'))))
    others.push(
      ...(await within('/Volumes')).filter(
        (path) => path !== '/Volumes/Macintosh HD',
      ),
    )
  } else if (process.platform === 'win32') {
    const { OneDrive, OneDriveCommercial, SystemDrive } = process.env
    synced.push(
      ...[OneDriveCommercial, OneDrive].filter((path) => path !== undefined),
    )
    for (const letter of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
      const drive = `${letter}:\\`
      if (drive === `${SystemDrive ?? 'C:'}\\`) continue
      if (await stat(drive).catch(() => null)) others.push(drive)
    }
  } else {
    const { username } = userInfo()
    others.push(
      ...(await within(join('/media', username))),
      ...(await within(join('/run/media', username))),
    )
  }
  return [...new Set([...synced, ...others])].filter(
    (path) => dirname(path) !== path || process.platform === 'win32',
  )
}
