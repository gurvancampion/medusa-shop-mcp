// Writes src/medusa-openapi.json: from the file Medusa publishes, only the requests this server makes and the fields they send.
// node scripts/openapi.mjs 2.25.2
import { writeFileSync } from 'node:fs'
import { parse } from 'yaml'
import { operations } from '../src/medusa.mjs'

const version = process.argv[2]
const response = await fetch(`https://docs.medusajs.com/api/download/admin?version=${version}`)
if (!response.ok) throw new Error(`Medusa publishes no file for ${version}`)
const full = parse(await response.text())

const paths = {}
const schemas = {}
const resolve = schema => schema.$ref ? full.components.schemas[schema.$ref.split('/').pop()] : schema

/** The fields of a body that are in `only`, and those Medusa's file forgets. */
function keepBody(body, only, missing) {
  const { schema } = body.content['application/json']
  const parts = (resolve(schema).allOf ?? [schema]).map(resolve)
  const all = Object.assign({}, ...parts.map(part => part.properties), missing)
  const properties = Object.fromEntries(Object.entries(all).filter(([field]) => only.includes(field)))
  return { content: { 'application/json': { schema: { type: 'object', required: parts.flatMap(part => part.required ?? []).filter(field => field in properties), properties } } } }
}

for (const [path, methods] of Object.entries(full.paths)) {
  for (const [method, { operationId, ...operation }] of Object.entries(methods)) {
    if (!operations[operationId]) continue
    const { only, missing } = operations[operationId]
    const parameters = operation.parameters.filter(one => one.in === 'path' || only.includes(one.name))
    const requestBody = operation.requestBody && keepBody(operation.requestBody, only, missing)
    paths[path] = { ...paths[path], [method]: { operationId, parameters, requestBody, responses: { 200: { description: 'OK' } } } }
    keepSchemas({ parameters, requestBody })
  }
}

function keepSchemas(node) {
  if (!node || typeof node !== 'object') return
  const name = typeof node.$ref === 'string' && node.$ref.split('/').pop()
  if (name && !schemas[name]) keepSchemas(schemas[name] = full.components.schemas[name])
  Object.values(node).forEach(keepSchemas)
}

const kept = { openapi: full.openapi, info: full.info, paths, components: { schemas } }
writeFileSync(new URL('../src/medusa-openapi.json', import.meta.url), `${JSON.stringify(kept, null, 1)}\n`)
