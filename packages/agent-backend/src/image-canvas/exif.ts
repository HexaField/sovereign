// Reads FocalLengthIn35mmFilm (tag 0xA405) from an EXIF block: a small TIFF parser, no dependency.
// `sharp(...).metadata().exif` is the block as stored in the file: it starts with the TIFF header (II or MM),
// or with "Exif\0\0" in front of it.

const TAG_EXIF_IFD = 0x8769
const TAG_FOCAL_35MM = 0xa405
const TYPE_SHORT = 3
const TYPE_LONG = 4

/** The 35 mm equivalent focal length in mm, or undefined when the block does not hold it. */
export function readFocal35mm(exif: Buffer | undefined): number | undefined {
  if (!exif) return undefined
  const base = exif.subarray(0, 6).toString('latin1') === 'Exif\0\0' ? 6 : 0
  if (exif.length < base + 8) return undefined
  const order = exif.subarray(base, base + 2).toString('latin1')
  if (order !== 'II' && order !== 'MM') return undefined
  const le = order === 'II'
  const u16 = (o: number) => (le ? exif.readUInt16LE(o) : exif.readUInt16BE(o))
  const u32 = (o: number) => (le ? exif.readUInt32LE(o) : exif.readUInt32BE(o))
  if (u16(base + 2) !== 42) return undefined

  /** The value of one tag in the IFD at `offset` (from the TIFF header), when it is a single SHORT or LONG. */
  const find = (offset: number, tag: number): number | undefined => {
    const at = base + offset
    if (at < base || at + 2 > exif.length) return undefined
    const count = u16(at)
    for (let i = 0; i < count; i++) {
      const e = at + 2 + i * 12
      if (e + 12 > exif.length) return undefined
      if (u16(e) !== tag) continue
      const type = u16(e + 2)
      if (u32(e + 4) !== 1) return undefined
      if (type === TYPE_SHORT) return u16(e + 8)
      if (type === TYPE_LONG) return u32(e + 8)
      return undefined
    }
    return undefined
  }

  const exifIfd = find(u32(base + 4), TAG_EXIF_IFD)
  if (exifIfd === undefined) return undefined
  const focal = find(exifIfd, TAG_FOCAL_35MM)
  return focal && focal > 0 ? focal : undefined
}
