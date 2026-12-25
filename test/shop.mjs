// A real, empty Medusa shop. DATABASE_URL must point to an empty Postgres database.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('./medusa', import.meta.url))

export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(done => server.close(done))
  return port
}

/** Waits until `check` answers something true. */
export async function until(check, what, seconds = 120) {
  const end = Date.now() + seconds * 1000
  while (Date.now() < end) {
    const found = await check()
    if (found) return found
    await new Promise(done => setTimeout(done, 200))
  }
  throw new Error(`Waited ${seconds} s for ${what}`)
}

export async function startShop() {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to an empty Postgres database')
  const port = await freePort()
  const env = { ...process.env, PORT: port, NODE_ENV: 'development', MEDUSA_DISABLE_TELEMETRY: 'true' }
  const medusa = (...args) => {
    const child = spawn('node_modules/.bin/medusa', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    child.output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', text => { child.output += text })
    return child
  }
  const run = async (...args) => {
    const child = medusa(...args)
    const [code] = await once(child, 'close')
    if (code) throw new Error(`medusa ${args[0]} failed:\n${child.output}`)
    return child.output
  }

  await rm(`${cwd}/static`, { recursive: true, force: true })
  await run('db:migrate')
  const key = /KEY=(sk_\w+)/.exec(await run('exec', './create-key.js'))[1]
  const child = medusa('start')
  const url = `http://localhost:${port}`
  await until(async () => {
    if (child.exitCode !== null) throw new Error(`Medusa stopped:\n${child.output}`)
    return fetch(`${url}/health`).then(answer => answer.ok, () => false)
  }, 'Medusa')

  /** Medusa's Admin API, to prepare and to check, beside the server under test. */
  async function admin(method, path, body) {
    const response = await fetch(`${url}/admin/${path}`, {
      method, headers: { authorization: `Basic ${btoa(`${key}:`)}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    })
    const answer = await response.json()
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(answer)}`)
    return answer
  }
  const stop = async () => { child.kill(); await once(child, 'close') }
  return { url, key, admin, stop, uploads: `${cwd}/static` }
}
