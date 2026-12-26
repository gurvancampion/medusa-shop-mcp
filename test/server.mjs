// Starts this package as a shop would, and talks to it with the official MCP client.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { freePort, until } from './shop.mjs'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
export const TOKENS = { reader: 'made-up-reader-token', shopkeeper: 'made-up-shopkeeper-token', owner: 'made-up-owner-token' }
const running = new Set()
export const stopAll = () => running.forEach(child => child.kill()) // what a failed test left
export const said = [] // everything any server answered or logged, to look for secrets

/** Adds `use`: calls a tool and gives { error } or its answer. */
async function connect(transport) {
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(transport)
  client.use = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args }).catch(error => ({ isError: true, content: [{ text: error.message }] }))
    const text = result.content.map(part => part.text).join('')
    said.push(text)
    return result.isError ? { error: text } : JSON.parse(text)
  }
  return client
}

export async function startServer(settings) {
  const port = await freePort()
  const env = { PATH: process.env.PATH, MCP_PORT: port, READER_TOKEN: TOKENS.reader, SHOPKEEPER_TOKEN: TOKENS.shopkeeper, OWNER_TOKEN: TOKENS.owner, CALLS_PER_MINUTE: 1000, ...settings }
  const child = spawn(process.execPath, [cli], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  running.add(child)
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', text => { log += text; said.push(String(text)) })
  const url = `http://127.0.0.1:${port}`
  await until(() => log.includes('Ready') || child.exitCode !== null, 'the server', 20)
  if (child.exitCode !== null) throw new Error(log)
  return {
    url,
    client: role => connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${TOKENS[role]}` } } })),
    upload: (bytes, token = TOKENS.shopkeeper) => fetch(`${url}/photos`, { method: 'POST', body: bytes, headers: token ? { authorization: `Bearer ${token}` } : {} }),
    stop: async () => { child.kill(); await once(child, 'close') },
  }
}

export const startStdio = settings => connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: { PATH: process.env.PATH, ...settings }, stderr: 'ignore' }))
