// Every setting, read from the environment and checked once, at the start.
import { statSync } from 'node:fs'
import { z } from 'zod'

const token = z.string().min(16, 'use at least 16 characters').optional()

const Settings = z.object({
  MEDUSA_URL: z.url({ protocol: /^https?$/ }).transform(url => url.replace(/\/+$/, '')),
  MEDUSA_API_KEY: z.string(),

  // HTTP when MCP_PORT is set, stdio otherwise
  MCP_PORT: z.coerce.number().int().positive().optional(),
  MCP_HOST: z.string().default('127.0.0.1'),
  READER_TOKEN: token,
  SHOPKEEPER_TOKEN: token,
  OWNER_TOKEN: token,
  MCP_ROLE: z.enum(['reader', 'shopkeeper', 'owner']).optional(),
  ALLOWED_ORIGINS: z.string().default('').transform(list => list.split(',').map(one => one.trim()).filter(Boolean)),
  CALLS_PER_MINUTE: z.coerce.number().int().positive().default(60),

  // Only needed when the shop has several
  CURRENCY: z.string().toLowerCase().optional(),
  STOCK_LOCATION_ID: z.string().optional(),
  SALES_CHANNEL_ID: z.string().optional(),
  SHIPPING_PROFILE_ID: z.string().optional(),

  PHOTO_DIR: z.string().refine(path => statSync(path, { throwIfNoEntry: false })?.isDirectory(), 'this folder does not exist').optional(),
  MAX_PHOTO_MB: z.coerce.number().positive().default(10),
  EXTENSION: z.string().optional(),
})

export function readSettings(env) {
  const filled = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''))
  const result = Settings.safeParse(filled)
  if (!result.success) throw new Error(`Check the settings:\n${z.prettifyError(result.error)}`)
  return result.data
}
