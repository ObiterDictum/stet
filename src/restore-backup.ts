import {
  BACKUP_NAME,
  listCopies,
  listDeletedCopies,
  readBackupMarker,
  readCopy,
  viewCopies,
  type BackupPlaces,
} from './backup'
import { TrackerRefusalError } from './errors'
import { collectHistory } from './history-file'
import { identityOf } from './identity'
import { openLibrary, type OwnLibrary } from './library'

export type FoundBackup = {
  readonly folder: string
  readonly name: string
  /** `null` if it never got as far as backing everything up. */
  readonly updatedAt: string | null
  readonly documents: number
}

/** The backups kept in a folder, the newest first. */
export async function findBackups(
  places: BackupPlaces,
  folder: string,
): Promise<readonly FoundBackup[]> {
  const found: FoundBackup[] = []
  for (const name of await places.list(folder)) {
    if (!BACKUP_NAME.test(name)) continue
    const marker = await readBackupMarker(places.open(folder, name)).catch(
      () => null,
    )
    if (!marker) continue
    const { updatedAt, documents } = marker
    found.push({ folder, name, updatedAt, documents })
  }
  return found.sort((a, b) =>
    (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
  )
}

export type RestoredBackup = {
  /** Titles, as are the others. */
  readonly restored: readonly string[]
  /** In the library already, and left as they are there. */
  readonly alreadyThere: readonly string[]
  /** Restored, but the backup should have had later versions as well. */
  readonly incomplete: readonly string[]
  /** How many could not be read, or have not arrived in this folder yet. */
  readonly missing: number
}

/**
 * Adds all documents in a backup to a library, which may have others. A library
 * that is not encrypted yet is given the same recovery code first, so that they
 * do not end up less protected than they were. Can be done again, for what was
 * missing the first time.
 */
export async function restoreBackup(input: {
  readonly places: BackupPlaces
  readonly from: Pick<FoundBackup, 'folder' | 'name'>
  readonly to: OwnLibrary
  readonly recoveryCode: string
}): Promise<RestoredBackup> {
  const { places, from, to, recoveryCode } = input
  const backup = places.open(from.folder, from.name)
  const marker = await readBackupMarker(backup)
  if (!marker) throw new TrackerRefusalError('backup_unavailable')

  // A document's id can have been used again. The later one has it now.
  const deleted = await listDeletedCopies(backup)
  const latest = new Map<string, { name: string; at: string; count: number }>()
  for (const name of await listCopies(backup)) {
    if (deleted.has(name)) continue
    const about = await readCopy(backup, name).catch(() => null)
    const copy = {
      name,
      at: about?.updatedAt ?? '',
      count: about?.versions ?? Infinity,
    }
    const home = name.split('.')[0]!
    const other = latest.get(home)
    if (!other || other.at < copy.at) latest.set(home, copy)
  }

  const copies = [...latest.values()]
  const view = await openLibrary(
    viewCopies(
      backup,
      copies.map(({ name }) => name),
    ),
    { recoveryCode },
  )
  if (!(await to.isEncrypted())) await to.encrypt({ recoveryCode })
  await identityOf(to).takeOver(identityOf(view))

  const restored: string[] = []
  const alreadyThere: string[] = []
  const incomplete: string[] = []
  for (const { name, count } of copies) {
    const one = await openLibrary(viewCopies(backup, [name]), { recoveryCode })
    const [document] = (await one.listDocuments()).documents
    if (!document) continue
    if (await to.findDocument(document.documentId)) {
      alreadyThere.push(document.title)
      continue
    }
    const history = await collectHistory(one, document).catch(() => null)
    if (!history) continue
    const sent = await one.sent.listSent(document.documentId).catch(() => null)
    await to.addHistory(history, { sent: sent ?? [] })
    restored.push(document.title)
    if (!sent || history.versions.length < count)
      incomplete.push(document.title)
  }
  const expected = Math.max(marker.documents, copies.length)
  const missing = Math.max(0, expected - restored.length - alreadyThere.length)
  return { restored, alreadyThere, incomplete, missing }
}
