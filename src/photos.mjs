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

const tooBig = max => new HttpError(413, `The limit for a photo is ${max / 1024 / 1024} MB`)

/** Turns the picture upright, keeps its colour profile, and writes it again without anything else. */
export async function clean(bytes) {
  const type = typeOf(bytes)
  const picture = sharp(bytes, { failOn: 'error' }).autoOrient().keepIccProfile()
  const cleaned = await picture.toFormat(type, type === 'png' ? {} : { quality: 90, chromaSubsampling: '4:4:4' }).toBuffer()
    .catch(() => { throw new Error('The picture is damaged') })
  return { bytes: cleaned, type }
}

/** Reads a photo from the folder and cleans it. */
export async function readPhoto(folder, name, max) {
  const root = await realpath(folder)
  const path = await realpath(join(root, name)).catch(() => '') // follows links, so a link cannot leave the folder
  if (!path.startsWith(root + sep)) throw new Error(`No photo "${name}" in the photo folder`)
  const file = await stat(path)
  if (!file.isFile()) throw new Error(`No photo "${name}" in the photo folder`)
  try {
    if (file.size > max) throw tooBig(max)
    const { bytes, type } = await clean(await readFile(path))
    return new File([bytes], `${parse(path).name}.${type}`, { type: `image/${type}` })
  }
  catch (error) { throw new Error(`"${name}": ${error.message}`) }
}

/** Saves an uploaded photo in the folder, under a new name. It is cleaned first, so its place data is never on the disk. */
export async function savePhoto(folder, request, max) {
  const chunks = []
  let size = 0
  for await (const chunk of request.body ?? []) { // read to the end: stopping early would cut the connection before the answer
    if ((size += chunk.length) <= max) chunks.push(chunk)
  }
  if (size > max) throw tooBig(max)
  const { bytes, type } = await clean(Buffer.concat(chunks)).catch(error => { throw error instanceof HttpError ? error : new HttpError(422, error.message) })
  if (bytes.length > max) throw tooBig(max)
  const name = `${randomUUID()}.${type}`
  await writeFile(join(folder, name), bytes, { flag: 'wx' })
  return { photo: name }
}
