// The general layer: an OpenAPI file, a list of operations and written tools make one MCP server.
// It knows nothing about the API behind it.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createOpenAPIServer } from '@prefecthq/fastmcp-ts/server'
import { z } from 'zod'

const ASK_A_PERSON = { 'anthropic/requiresUserInteraction': true }
export const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/ // no slash, dot, percent or space: nothing that changes an address

/** An ID as a tool's field. */
export const id = description => z.string().regex(ID, 'not a valid ID').describe(description)

/** One part of an address: it cannot become two, nor lead elsewhere. */
export function segment(value) {
  if (typeof value !== 'string' || ['', '.', '..'].includes(value)) throw new Error('Not a valid ID')
  return encodeURIComponent(value)
}

/**
 * - `operations`: operationId (or "GET /path") → { name, description, roles, only, required, limits, query, queryOf, ask }.
 *   `only` lists the fields a caller may send, `required` those the API does not ask for but we do, `limits` adds JSON Schema to some of them,
 *   `query` is always sent and cannot be changed. `queryOf` gives a role another one.
 * - `tokens`: role → token, for HTTP. `role`: the one role of stdio.
 */
export function createServer({ name, version, instructions, spec, baseUrl, headers, fetch = globalThis.fetch, operations, roles, tokens = {}, role, allowedOrigins = [], callsPerMinute }) {
  const tools = new Map() // name → { roles, ask, input, query, queryOf }
  const running = new AsyncLocalStorage() // the fixed query of the current call
  const rules = new Map() // name → functions that may refuse the call

  function register(name, { roles: allowed, ask = false, input, query, queryOf }) {
    if (tools.has(name)) throw new Error(`Two tools are named ${name}`)
    if (!allowed?.length || !allowed.every(r => roles.includes(r))) throw new Error(`${name}: "roles" must name at least one of ${roles.join(', ')}`)
    tools.set(name, { roles: allowed, ask, input, query, queryOf })
  }

  const calls = new Map() // role → { since, count }: one token per role, so one counter per token
  function countCall(role) {
    let entry = calls.get(role)
    if (!entry || Date.now() - entry.since >= 60_000) calls.set(role, entry = { since: Date.now(), count: 0 })
    if (++entry.count > callsPerMinute) throw new HttpError(429, `Too many calls: the limit is ${callsPerMinute} a minute`)
  }

  // Every list and every call passes here. A tool that is not registered above does not exist.
  const roleOf = context => context.mcpContext.auth?.clientId ?? role
  const guard = {
    async onListTools(context, next) {
      const result = await next()
      const visible = result.tools.filter(tool => tools.get(tool.name)?.roles.includes(roleOf(context)))
      return { ...result, tools: visible.map(tool => tools.get(tool.name).ask ? { ...tool, _meta: { ...tool._meta, ...ASK_A_PERSON } } : tool) }
    },
    async onCallTool(context, next) {
      countCall(roleOf(context))
      const { name, arguments: args = {} } = context.request
      const tool = tools.get(name)
      if (!tool?.roles.includes(roleOf(context))) throw new Error(`Unknown tool: "${name}"`)
      const checked = tool.input.safeParse(args) // FastMCP does not check the fields of a generated tool
      if (!checked.success) throw new Error(z.prettifyError(checked.error))
      for (const rule of rules.get(name) ?? []) await rule(checked.data)
      return running.run(tool.queryOf?.[roleOf(context)] ?? tool.query ?? {}, next)
    },
  }

  const operationOf = route => operations[route.operationId] ?? operations[`${route.method.toUpperCase()} ${route.path}`]
  const server = createOpenAPIServer({
    spec, name, version, validateOutput: false,
    serverOptions: { instructions, middleware: [guard], toolsPageSize: 1000 }, // one page: a page's cursor holds a tool's name
    client: { baseUrl, headers, fetch: send },
    routeMapFn: route => operationOf(route) ? 'tool' : 'exclude',
    componentFn: (route, component) => {
      const { name, description, roles, only, required, limits, query, queryOf, ask } = operationOf(route)
      const schema = component.inputSchema = onlyFields(component.inputSchema, only, required, limits, route)
      const readOnly = route.method.toUpperCase() === 'GET'
      Object.assign(component, { name, description, annotations: hints(readOnly) })
      register(name, { roles, ask, input: z.fromJSONSchema(schema), query, queryOf })
    },
  })
  // FastMCP only logs an error thrown above, so look at what was really made.
  for (const [key, { name }] of Object.entries(operations)) if (!tools.has(name)) throw new Error(`No tool could be made from ${key}: see the log`)

  async function send(url, init) {
    const address = new URL(url)
    for (const [key, value] of Object.entries(running.getStore())) address.searchParams.set(key, value)
    let problem
    try {
      const response = await fetch(address, init)
      if (response.ok) await response.clone().json()
      if (response.status < 500) return response
      problem = `${response.status} ${await response.text()}`
    }
    catch (error) { problem = error.message }
    // Not a refusal: a change may have been done. It is never sent again from here.
    throw new Error(`No clear answer from the API: ${problem}.${init.method === 'GET' ? '' : ' This may have been done: read what it changes before you try again.'}`)
  }

  /** A written tool. `input` is an object of Zod fields; any other field is refused. */
  function tool({ name, roles, ask, readOnly = false, input = {}, annotations, ...config }, run) {
    const schema = z.strictObject(input)
    register(name, { roles, ask, input: schema })
    server.tool({ ...config, name, input: schema, annotations: { ...hints(readOnly), ...annotations } }, run)
  }

  /** `check` gets the fields of a call before the tool runs, and throws to refuse it. */
  function rule(name, check) {
    if (!tools.has(name)) throw new Error(`A rule names the tool ${name}, which does not exist`)
    rules.set(name, [...rules.get(name) ?? [], check])
  }

  const routes = new Map([['/mcp', { roles, run: (request, role) => server.fetch(request, { authInfo: { token: role, clientId: role, scopes: [] } }) }]])
  /** An HTTP address beside /mcp, for what does not fit in a tool call. */
  function post(path, roles, run) {
    routes.set(path, { roles, run: async (request, role) => {
      if (request.method !== 'POST') throw new HttpError(405, 'Use POST')
      countCall(role)
      return Response.json(await run(request))
    } })
  }

  // The token is checked here, before anything else. FastMCP's own custom routes skip its check, and read a body as text.
  const hash = text => createHash('sha256').update(text ?? '').digest('hex') // compared instead of the token, so that the time taken tells nothing about it
  const roleOfToken = new Map(Object.entries(tokens).map(([role, token]) => [hash(`Bearer ${token}`), role]))
  async function answer(request) {
    try {
      const origin = request.headers.get('origin') // only a web page sends one
      if (origin && !allowedOrigins.includes(origin)) throw new HttpError(403, 'This origin is not allowed')
      const role = roleOfToken.get(hash(request.headers.get('authorization')))
      if (!role) throw new HttpError(401, 'A valid token is needed')
      const route = routes.get(new URL(request.url).pathname)
      if (!route?.roles.includes(role)) throw new HttpError(404, 'Not found')
      return await route.run(request, role)
    }
    catch (error) {
      if (!(error instanceof HttpError)) console.error(error)
      return Response.json({ error: error instanceof HttpError ? error.message : 'Internal error' }, { status: error.status ?? 500, headers: error.status === 401 ? { 'www-authenticate': 'Bearer' } : {} })
    }
  }

  async function listen({ host, port }) {
    if (!roleOfToken.size) throw new Error('HTTP needs at least one token')
    if (roleOfToken.size !== Object.keys(tokens).length) throw new Error('Two roles have the same token')
    const http = createHttpServer(async (incoming, outgoing) => {
      const { method, headers, url } = incoming
      const hasBody = !['GET', 'HEAD'].includes(method)
      // Read only when asked, and still open when a reader stops early: the answer goes out on the same connection.
      const body = hasBody && { body: incoming.iterator({ destroyOnReturn: false }), duplex: 'half' }
      const gone = new AbortController()
      outgoing.on('close', () => gone.abort())
      try {
        const response = await answer(new Request(new URL(url, 'http://localhost'), { method, headers, signal: gone.signal, ...body }))
        const headersOut = Object.fromEntries(response.headers)
        if (hasBody && !incoming.readableEnded) { // answered before the end of the request: do not read the rest
          const text = await response.text()
          outgoing.writeHead(response.status, { ...headersOut, connection: 'close', 'content-length': Buffer.byteLength(text) }).write(text)
          setTimeout(() => outgoing.destroy(), 1000) // closing at once could cut off the answer
          return
        }
        outgoing.writeHead(response.status, headersOut)
        await pipeline(response.body ? Readable.fromWeb(response.body) : [], outgoing)
      }
      catch { outgoing.destroy() } // the caller left, or sent what is not HTTP
    })
    await new Promise((resolve, reject) => http.once('error', reject).listen(port, host, resolve))
    return http
  }

  function stdio() {
    if (!roles.includes(role)) throw new Error(`stdio needs a role: ${roles.join(' or ')}`)
    process.env.MCP_TRANSPORT = 'stdio' // FastMCP lets this variable win over the option, and would open a port without a token
    return server.run({ transport: 'stdio' })
  }

  return { tool, rule, post, listen, stdio }
}

/** An error whose message and status may be shown to the caller. */
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

const hints = readOnly => ({ readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: false })

/** Keeps the listed fields and the IDs of the address, and refuses all others, at every depth. */
function onlyFields({ properties, required = [], $defs = {}, ...schema }, only, more = [], limits = {}, route) {
  const kept = {}
  for (const field of only) {
    if (!properties[field]) throw new Error(`"${field}" is not a field of ${route.method} ${route.path}`)
    kept[field] = { ...properties[field], ...limits[field] }
  }
  for (const { name, location, description } of route.parameters) {
    // FastMCP adds "__path" when the body has a field of the same name.
    if (location === 'path') kept[`${name}__path` in properties ? `${name}__path` : name] = { type: 'string', pattern: ID.source, description }
  }
  const used = {}
  const close = (node, isFields = false) => { // `isFields`: the node lists fields by name, and is not a schema itself
    if (Array.isArray(node)) return node.map(one => close(one))
    if (!node || typeof node !== 'object') return node
    if (typeof node.$ref === 'string') {
      const name = node.$ref.split('/').pop()
      if (!(name in used)) { used[name] = {}; used[name] = close($defs[name]) }
      return node
    }
    const closed = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, close(value, !isFields && key === 'properties')]))
    if (!isFields && node.properties) Object.assign(closed, { type: node.type ?? 'object', additionalProperties: false }) // Zod ignores the fields without a type
    if (!isFields && node.properties) delete closed.required // left to the API: its file may ask for fields that can be empty
    return closed
  }
  const result = close({ ...schema, type: 'object', properties: kept })
  return { ...result, required: [...new Set([...required, ...more])].filter(field => field in kept), ...(Object.keys(used).length && { $defs: used }) }
}
