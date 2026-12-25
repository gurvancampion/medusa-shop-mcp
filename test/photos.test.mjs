// The limits on photos.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'
import { readPhoto, savePhoto } from '../src/photos.mjs'

const flat = (width, height) => sharp({ create: { width, height, channels: 3, background: 'red' } })

test('a small file that holds a huge picture is refused; a 48-million-pixel phone photo is not', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'photos-'))
  const save = async picture => savePhoto(folder, new Request('http://x', { method: 'POST', body: await picture.jpeg().toBuffer() }), 10_000_000)
  await assert.rejects(save(flat(7200, 7200)), { status: 422, message: /50 million pixels/ })
  assert.ok((await save(flat(8064, 6048))).photo)
  await rm(folder, { recursive: true })
})

test('the size limit also counts after cleaning, from the folder and by upload', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'photos-'))
  const noise = { create: { width: 600, height: 600, channels: 3, background: 'red', noise: { type: 'gaussian', mean: 128, sigma: 60 } } }
  const photo = await sharp(noise).jpeg({ quality: 30 }).toBuffer()
  const max = photo.length + 1000 // accepted as it comes, but cleaning makes it bigger
  await writeFile(join(folder, 'a.jpg'), photo)
  await assert.rejects(readPhoto(folder, 'a.jpg', max), /limit for a photo/)
  await assert.rejects(savePhoto(folder, new Request('http://x', { method: 'POST', body: photo }), max), { status: 413 })
  assert.ok(await readPhoto(folder, 'a.jpg', max * 10))
  await rm(folder, { recursive: true })
})

test('photos are cleaned one at a time, and a damaged one does not stop the next', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'photos-'))
  const good = await flat(2000, 2000).jpeg().toBuffer()
  const send = body => savePhoto(folder, new Request('http://x', { method: 'POST', body }), 10_000_000)
  let most = 0
  const watch = setInterval(() => { const { queue, process } = sharp.counters(); most = Math.max(most, queue + process) }, 1)
  const results = await Promise.allSettled([good, good.subarray(0, 200), good, good, good, good].map(send))
  clearInterval(watch)
  assert.deepEqual(results.map(one => one.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
  assert.equal(most, 1)
  await rm(folder, { recursive: true })
})
