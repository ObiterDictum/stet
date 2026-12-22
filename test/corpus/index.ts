import { readFile } from 'node:fs/promises'

/** Invented contracts covering what Word files hold. Nothing here is real. */
export const corpusManifest = [
  {
    id: 'comments-and-replies',
    sha256: 'baf6ccc62cdafd3ed7b741f8836db2507c6380909772e6335244d9f49bcefd77',
  },
  {
    id: 'mixed-styles-direct-formatting',
    sha256: '80e2fb09dad1666b569508717cea3322d9b8afe3717e1328296f3cec672a716e',
  },
  {
    id: 'numbered-clauses-defined-terms',
    sha256: '563a296082294ed4fc16e9f613417ed8b005f269e5832fc7ac4f511a257ea100',
  },
  {
    id: 'preexisting-tracked-changes',
    sha256: '31ce98292dfa52f07d79055de4977a69b8d15f85b92829b2f424b3ac6127ac63',
  },
  {
    id: 'sections-notes-headers-footers',
    sha256: 'af96398e5028251a2dfd0855b541446783a30a2ae49ba91b9347b5e1296c7ced',
  },
  {
    id: 'tables-fields-bundle',
    sha256: '6b73a4285ee5012bfba64f747a52caad40542c26e6b0ba55dcfc685cc5cffdf9',
  },
] as const

export type CorpusDocumentId = (typeof corpusManifest)[number]['id']

export async function corpusDocument(
  id: CorpusDocumentId,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await readFile(new URL(`${id}.docx`, import.meta.url)))
}
