// Photos: read from one folder, believed by their content, and cleaned of place and camera data.
import { randomUUID } from 'node:crypto'
import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join, parse, sep } from 'node:path'
import sharp from 'sharp'
import { HttpError } from './general.mjs'

/** The type of a picture, from its first bytes: its name and its declared type may lie. */
function typeOf(bytes) {
  const head = bytes.toString('latin1', 0, 12)
  if (head.startsWith('\xff\xd8\xff')) return 'jpeg'
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png'
  if (/^RIFF[^]{4}WEBP/.test(head)) return 'webp'
  throw new HttpError(415, 'Not a JPEG, PNG or WebP picture')
}

const tooBig = max => new HttpError(413, `The limit for a photo is ${max / 1024 / 1024} MB, also after cleaning, which can make it bigger`)
const MAX_PIXELS = 50_000_000 // phones go to 48 million

/** Turns the picture upright, keeps its colour profile, and writes it again without anything else. */
async function clean(bytes, max) {
  const type = typeOf(bytes)
  const picture = sharp(bytes, { failOn: 'error', limitInputPixels: MAX_PIXELS }).timeout({ seconds: 30 }).autoOrient().keepIccProfile()
    .toFormat(type, type === 'png' ? {} : { quality: 90, chromaSubsampling: '4:4:4' })
  const work = lastWork.then(() => picture.toBuffer()) // one at a time: a big picture takes much memory
  lastWork = work.catch(() => {})
  const cleaned = await work.catch(() => { throw new HttpError(422, 'The picture is damaged, has more than 50 million pixels, or takes too long to clean') })
  if (cleaned.length > max) throw tooBig(max)
  return { bytes: cleaned, type }
}
let lastWork = Promise.resolve()

/** Reads a photo from the folder and cleans it. */
export async function readPhoto(folder, name, max) {
  const root = await realpath(folder)
  const path = await realpath(join(root, name)).catch(() => '') // follows links, so a link cannot leave the folder
  if (!path.startsWith(root + sep)) throw new Error(`No photo "${name}" in the photo folder`)
  const file = await stat(path)
  if (!file.isFile()) throw new Error(`No photo "${name}" in the photo folder`)
  try {
    if (file.size > max) throw tooBig(max)
    const { bytes, type } = await clean(await readFile(path), max)
    return new File([bytes], `${parse(path).name}.${type}`, { type: `image/${type}` })
  }
  catch (error) { throw new Error(`"${name}": ${error.message}`) }
}

/** Saves an uploaded photo in the folder, under a new name. It is cleaned first, so its place data is never on the disk. */
export async function savePhoto(folder, request, max) {
  const chunks = []
  let size = 0
  for await (const chunk of request.body ?? []) {
    if ((size += chunk.length) > max) throw tooBig(max)
    chunks.push(chunk)
  }
  const { bytes, type } = await clean(Buffer.concat(chunks), max)
  const name = `${randomUUID()}.${type}`
  await writeFile(join(folder, name), bytes, { flag: 'wx' })
  return { photo: name }
}
