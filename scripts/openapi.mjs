// Writes src/medusa-openapi.json: from the file Medusa publishes, only the requests this server makes.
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
for (const [path, methods] of Object.entries(full.paths)) {
  for (const [method, { operationId, parameters, requestBody }] of Object.entries(methods)) {
    if (!operations[operationId]) continue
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
