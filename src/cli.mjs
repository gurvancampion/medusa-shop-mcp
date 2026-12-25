#!/usr/bin/env node
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { id } from './general.mjs'
import { createMedusaServer } from './medusa.mjs'
import { readSettings } from './settings.mjs'

try {
  const settings = readSettings(process.env)
  const { tool, rule, api, listen, stdio } = createMedusaServer(settings)
  if (settings.EXTENSION) {
    const extension = await import(pathToFileURL(resolve(settings.EXTENSION)))
    await extension.default({ tool, rule, api, id, z }) // `z` and `id` are given, so the file needs no package of its own
  }
  if (settings.MCP_PORT) {
    await listen({ host: settings.MCP_HOST, port: settings.MCP_PORT })
    console.error(`Ready on http://${settings.MCP_HOST}:${settings.MCP_PORT}/mcp`)
  }
  else await stdio()
}
catch (error) {
  console.error(error.message)
  process.exit(1)
}
