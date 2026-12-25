// The general layer on a made-up API that is not Medusa.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createServer, segment } from '../src/general.mjs'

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
        requestBody: { content: { 'application/json': { schema: schema({ id: text, title: text, secret: text, cover: { ...schema({ colour: text }), type: ['object', 'null'] }, author: { $ref: '#/components/schemas/Author' } }, ['secret']) } } },
      },
    },
  },
}
const operations = {
  'GET /books': { name: 'list_books', description: 'x', roles: ['guest', 'owner'], only: ['q'], query: { fields: 'title' } },
  changeBook: { name: 'change_book', description: 'x', roles: ['owner'], only: ['title', 'author', 'cover'], ask: true },
}
const sent = []
const options = {
  name: 'library', version: '1', spec, operations, baseUrl: 'http://library.example/v1', headers: { 'x-key': 'k' }, roles: ['guest', 'owner'], tokens: { guest: 'g', owner: 'o' }, callsPerMinute: 100,
  fetch: async (url, { method, body }) => { sent.push([method, String(url), body && JSON.parse(body)]); return Response.json({ ok: true }) },
}

let http, client
before(async () => {
  http = await createServer(options).listen({ host: '127.0.0.1', port: 0 })
  client = new Client({ name: 'test', version: '0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.address().port}/mcp`), { requestInit: { headers: { authorization: 'Bearer o' } } }))
})
after(async () => { await client.close(); http.close() })
const refused = async args => (await client.callTool({ name: 'change_book', arguments: args })).isError === true

test('only the listed operations become tools, with only the listed fields', async () => {
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => [tool.name, Object.keys(tool.inputSchema.properties)]), [['list_books', ['q']], ['change_book', ['title', 'author', 'cover', 'id__path']]])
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
  assert.ok(await refused({ id__path: '../users', title: 'x' }))
  assert.equal(sent.length, 0)
  assert.equal(await refused({ id__path, title: 'x', author: { name: 'y', papers: [{ title: 'z' }] } }), false)
  assert.deepEqual(sent.pop(), ['POST', 'http://library.example/v1/books/book_1', { title: 'x', author: { name: 'y', papers: [{ title: 'z' }] } }])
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
