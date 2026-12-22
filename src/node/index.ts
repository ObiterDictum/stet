import { homedir } from 'node:os'
import { join } from 'node:path'

export { createBackupPlaces, suggestBackupFolders } from './backup-places'
export {
  findComputerKeys,
  type CommandResult,
  type RunCommand,
} from './computer-keys'
export { createFolderFiles } from './folder-files'

/** Where every app on this computer finds the same library. */
export function defaultLibraryFolder(): string {
  return process.env.STET_LIBRARY || join(homedir(), '.stet')
}
