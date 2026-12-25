// The general layer on a made-up API that is not Medusa.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createServer, segment } from '../src/general.mjs'
import { savePhoto } from '../src/photos.mjs'
import { readSettings } from '../src/settings.mjs'

const schema = (properties, required = []) => ({ type: 'object', properties, required })
const text = { type: 'string' }
const spec = {
  openapi: '3.1.0', info: { title: 'Library', version: '1' },
  components: { schemas: { Author: schema({ name: text, papers: { type: 'array', items: { $ref: '#/components/schemas/Paper' } } }), Paper: schema({ title: text }) } },
  paths: {
    '/books': { get: { parameters: [{ name: 'q', in: 'query', schema: text }, { name: 'fields', in: 'query', schema: text }], responses: {} } },
    '/books/{id}': {
      get: { operationId: 'readBook', parameters: [{ name: 'id', in: 'path', required: true, schema: text }], responses: {} },
      post: {
        operationId: 'changeBook', parameters: [{ name: 'id', in: 'path', required: true, schema: text }], responses: {},
        requestBody: { content: { 'application/json': { schema: schema({ id: text, title: text, secret: text, cover: { ...schema({ colour: text }), type: ['object', 'null'] }, shelf: { properties: { room: text, properties: { properties: { floor: text } } } }, author: { $ref: '#/components/schemas/Author' } }, ['secret']) } } },
      },
    },
  },
}
const operations = {
  'GET /books': { name: 'list_books', description: 'x', roles: ['guest', 'owner'], only: ['q'], query: { fields: 'title' } },
  changeBook: { name: 'change_book', description: 'x', roles: ['owner'], only: ['title', 'author', 'cover', 'shelf'], limits: { title: { minLength: 2 } }, ask: true },
}
const sent = []
const options = {
  name: 'library', version: '1', spec, operations, baseUrl: 'http://library.example/v1', headers: { 'x-key': 'k' }, roles: ['guest', 'owner'], tokens: { guest: 'g', owner: 'o' }, callsPerMinute: 1000, allowedOrigins: ['https://chat.example'],
  fetch: async (url, { method, body }) => { sent.push([method, String(url), body && JSON.parse(body)]); return Response.json({ ok: true }) },
}

let http, client
before(async () => {
  const server = createServer(options)
  server.post('/photos', ['owner'], request => savePhoto('/no/such/folder', request, 1000))
  http = await server.listen({ host: '127.0.0.1', port: 0 })
  client = new Client({ name: 'test', version: '0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp`), { requestInit: { headers: { authorization: 'Bearer o' } } }))
})
after(async () => { await client.close(); http.close() })
const refused = async args => (await client.callTool({ name: 'change_book', arguments: args })).isError === true

test('only the listed operations become tools, with only the listed fields', async () => {
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => [tool.name, Object.keys(tool.inputSchema.properties)]), [['list_books', ['q']], ['change_book', ['title', 'author', 'cover', 'shelf', 'id__path']]])
  assert.deepEqual(tools[1].inputSchema.required, ['id__path'])
  assert.deepEqual(tools.map(tool => tool.annotations.readOnlyHint), [true, false])
})

test('the fixed part of the query is always sent', async () => {
  await client.callTool({ name: 'list_books', arguments: { q: 'a&fields=secret' } })
  assert.deepEqual(sent.pop(), ['GET', 'http://library.example/v1/books?q=a%26fields%3Dsecret&fields=title', undefined])
})

test('unknown fields are refused at every depth, and nothing is sent', async () => {
  const id__path = 'book_1'
  assert.ok(await refused({ id__path, secret: 'x' }))
  assert.ok(await refused({ id__path, author: { name: 'x', secret: 'x' } }))
  assert.ok(await refused({ id__path, author: { papers: [{ title: 'x', secret: 'x' }] } }))
  assert.ok(await refused({ id__path, cover: { colour: 'x', secret: 'x' } }))
  assert.ok(await refused({ id__path, shelf: { room: 'x', secret: 'x' } }), 'an object without a type')
  assert.ok(await refused({ id__path, shelf: { properties: { floor: 'x', secret: 'x' } } }), 'a field that is itself named properties')
  assert.ok(await refused({ id__path, title: 'x' }), 'a limit of the list')
  assert.ok(await refused({ id__path: '../users', title: 'x' }))
  assert.equal(sent.length, 0)
  assert.equal(await refused({ id__path, title: 'xx', shelf: { room: 'x', properties: { floor: 'x' } }, author: { name: 'y', papers: [{ title: 'z' }] } }), false)
  assert.deepEqual(sent.pop(), ['POST', 'http://library.example/v1/books/book_1', { title: 'xx', shelf: { room: 'x', properties: { floor: 'x' } }, author: { name: 'y', papers: [{ title: 'z' }] } }])
})

test('a mistake in the list stops the start', () => {
  const start = (key, change) => () => createServer({ ...options, operations: { [key]: { ...operations.changeBook, ...change } } })
  assert.throws(start('noSuchOperation'), /No tool could be made from noSuchOperation/)
  assert.throws(start('changeBook', { only: ['titel'] }), /No tool could be made/)
  assert.throws(start('changeBook', { roles: ['ownr'] }), /No tool could be made/)
  assert.throws(() => createServer(options).rule('no_such_tool', () => {}), /does not exist/)
  assert.throws(() => createServer(options).tool({ name: 'x', description: 'x' }, () => {}), /"roles" must name/)
})

test('a part of an address stays one part', () => {
  assert.equal(segment('a/../b?c#d%2F'), 'a%2F..%2Fb%3Fc%23d%252F')
  for (const bad of ['', '.', '..', 5, null, undefined, ['a']]) assert.throws(() => segment(bad))
})

test('a refused upload gets its answer, and the next request too', async () => {
  const url = `http://127.0.0.1:${http.address().port}/photos`
  const send = (token, size) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: Buffer.alloc(size), signal: AbortSignal.timeout(2000) }).then(answer => answer.status)
  for (let i = 0; i < 20; i++) {
    assert.equal(await send('o', 160_000), 413)
    assert.equal(await send('wrong', 160_000), 401)
    assert.equal(await send('g', 160_000), 404)
    assert.equal(await send('o', 10), 415)
  }
})

test('an endless upload is stopped', async () => {
  let sent = 0
  const endless = new ReadableStream({ pull(controller) { sent += 65536; controller.enqueue(new Uint8Array(65536)) } })
  const answer = await fetch(`http://127.0.0.1:${http.address().port}/photos`, { method: 'POST', headers: { authorization: 'Bearer o' }, body: endless, duplex: 'half', signal: AbortSignal.timeout(3000) })
  assert.equal(answer.status, 413)
  assert.match((await answer.json()).error, /limit for a photo/)
  assert.ok(sent < 50_000_000)
})

test('a request from a web page is refused, unless its origin is allowed', async () => {
  const url = `http://127.0.0.1:${http.address().port}`
  const send = (path, origin, token = 'o') => fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(origin && { origin }) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then(answer => answer.status)
  for (const origin of ['https://evil.example', 'http://localhost', 'null', 'https://chat.example.evil.example']) for (const path of ['/mcp', '/photos']) assert.equal(await send(path, origin), 403, origin)
  assert.equal(await send('/mcp', 'https://chat.example'), 200)
  assert.equal(await send('/mcp', 'https://chat.example', 'wrong'), 401)
  assert.equal(await send('/mcp'), 200)
  const origins = ALLOWED_ORIGINS => readSettings({ MEDUSA_URL: 'http://shop.example', MEDUSA_API_KEY: 'x', ALLOWED_ORIGINS }).ALLOWED_ORIGINS
  assert.deepEqual([origins(undefined), origins('https://a.example, https://b.example')], [[], ['https://a.example', 'https://b.example']])
})
