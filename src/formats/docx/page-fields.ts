import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

const COMPLEX_FIELD =
  /<w:fldChar\b[^>]*\bw:fldCharType="begin"[^>]*>(?:(?!\bw:fldCharType="(?:begin|end)")[^])*<w:fldChar\b[^>]*\bw:fldCharType="end"[^>]*(?:\/>|>\s*<\/w:fldChar>)/gu
const SIMPLE_FIELD =
  /<w:fldSimple\b[^>]*\bw:instr="([^"]*)"[^>]*(?:\/>|>((?:(?!<\/?w:fldSimple\b)[^])*)<\/w:fldSimple>)/gu
const INSTRUCTION =
  /<w:(instrText|delInstrText)\b[^>]*(?<!\/)>([^<]*)<\/w:\1>/gu
const PAGE_FIELD = /^\s*(PAGE|NUMPAGES|SECTIONPAGES|PAGEREF)(?![^\s\\])/iu
const SPANS_MORE_THAN_RUNS =
  /<\/?w:(?:p|ins|del|moveFrom|moveTo|hyperlink|sdt|sdtContent|smartTag|fldSimple)[\s/>]/u
const RUN_PROPERTIES = /<w:rPr>[^]*?<\/w:rPr>/u

function placeholder(instruction: string): string | null {
  const code = PAGE_FIELD.exec(instruction)?.[1]
  return code === undefined ? null : `<w:t>[${code.toUpperCase()}]</w:t>`
}

function namePageFieldsInXml(xml: string): string {
  return xml
    .replace(COMPLEX_FIELD, (field) => {
      if (SPANS_MORE_THAN_RUNS.test(field)) return field
      const instruction = [...field.matchAll(INSTRUCTION)]
        .map(([, , text]) => text)
        .join('')
      return placeholder(instruction) ?? field
    })
    .replace(
      SIMPLE_FIELD,
      (field, instruction: string, content: string | undefined) => {
        const name = placeholder(instruction)
        if (name === null) return field
        const properties = RUN_PROPERTIES.exec(content ?? '')?.[0] ?? ''
        return `<w:r>${properties}${name}</w:r>`
      },
    )
}

export function namePageFields(bytes: Uint8Array): Uint8Array {
  const parts = unzipSync(bytes)
  let changed = false
  for (const [name, content] of Object.entries(parts)) {
    if (!name.endsWith('.xml')) continue
    const xml = strFromU8(content)
    const named = namePageFieldsInXml(xml)
    if (named === xml) continue
    parts[name] = strToU8(named)
    changed = true
  }
  return changed ? zipSync(parts) : bytes
}
