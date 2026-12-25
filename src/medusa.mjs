// The Medusa layer: the operations to show, and written tools for what takes several calls.
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { createServer, id, segment } from './general.mjs'
import { readPhoto, savePhoto } from './photos.mjs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const EVERYONE = ['reader', 'shopkeeper']
const SHOPKEEPER = ['shopkeeper']

const PRICES = 'variants.id,variants.title,variants.prices.id,variants.prices.amount,variants.prices.currency_code,variants.prices.min_quantity,variants.prices.max_quantity,variants.prices.price_rules.attribute,variants.prices.price_rules.value'
const STOCK = 'variants.id,variants.title,variants.inventory_items.inventory.id,variants.inventory_items.inventory.location_levels.location_id,variants.inventory_items.inventory.location_levels.stocked_quantity,variants.inventory_items.inventory.location_levels.reserved_quantity'
const TEXTS = 'id,title,subtitle,description,status'
const PAGE = { limit: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 } }
const ORDER = 'id,display_id,created_at,status,payment_status,fulfillment_status,currency_code,total' // nothing about the buyer

export const operations = {
  GetProducts: { name: 'list_products', roles: EVERYONE, description: 'Search products by text or status.', only: ['q', 'status', 'limit', 'offset'], limits: PAGE, query: { fields: 'id,title,status,thumbnail' } },
  GetProductsId: { name: 'get_product', roles: EVERYONE, description: 'One product: texts, photos, variants, prices and stock.', only: [], query: { fields: `${TEXTS},thumbnail,images.url,${PRICES},${STOCK}` } },
  PostProductsId: { name: 'change_texts', roles: SHOPKEEPER, description: 'Change the title, subtitle or description of a product.', only: ['title', 'subtitle', 'description'], limits: { title: { pattern: '\\S' } }, query: { fields: TEXTS } },
  GetOrders: { name: 'list_orders', roles: EVERYONE, description: 'The latest orders, without the buyers\' details.', only: ['limit', 'offset'], limits: PAGE, query: { fields: ORDER, order: '-created_at' } },
  GetOrdersId: { name: 'get_order', roles: EVERYONE, description: 'One order and its items, without the buyer\'s details.', only: [], query: { fields: `${ORDER},items.title,items.quantity,items.unit_price` } },
}

export function createMedusaServer(settings) {
  const headers = { authorization: `Basic ${Buffer.from(`${settings.MEDUSA_API_KEY}:`).toString('base64')}` }
  const maxPhoto = settings.MAX_PHOTO_MB * 1024 * 1024

  const server = createServer({
    name: 'medusa-shop', version, operations, headers,
    instructions: 'Tools for a Medusa shop. Prices are in major units: 279.5 means 279.50. A new product is a draft until it is published.',
    spec: JSON.parse(readFileSync(new URL('./medusa-openapi.json', import.meta.url))),
    baseUrl: settings.MEDUSA_URL,
    fetch: (url, init) => fetch(String(url).replace(/([?&])status=/g, '$1status[]='), init), // Medusa refuses a list of one without the brackets
    roles: EVERYONE,
    tokens: Object.fromEntries(Object.entries({ reader: settings.READER_TOKEN, shopkeeper: settings.SHOPKEEPER_TOKEN }).filter(([, token]) => token)),
    role: settings.MCP_ROLE,
    allowedOrigins: settings.ALLOWED_ORIGINS,
    callsPerMinute: settings.CALLS_PER_MINUTE,
  })
  const { tool, post } = server

  /** Calls Medusa's Admin API. `path` is a list, so that no part of the address can change the others. */
  async function api(method, path, { query = {}, body } = {}) {
    const isForm = body instanceof FormData
    const response = await fetch(`${settings.MEDUSA_URL}/admin/${path.map(segment).join('/')}?${new URLSearchParams(query)}`, {
      method,
      headers: { ...headers, ...(body && !isForm && { 'content-type': 'application/json' }) },
      body: isForm ? body : body && JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    })
    const answer = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(`Medusa answered ${response.status}: ${answer.message ?? response.statusText}`)
    return answer
  }

  /** The setting, or the only one the shop has. */
  function choose(setting, found, what) {
    const wanted = settings[setting]
    if (wanted && !found.includes(wanted)) throw new Error(`${setting} is not one of the shop's ${what}: ${found.join(', ')}`)
    if (!wanted && !found.length) throw new Error(`The shop has no ${what}: add one in Medusa`)
    if (!wanted && found.length > 1) throw new Error(`The shop has several ${what}: set ${setting} to one of ${found.join(', ')}`)
    return wanted ?? found[0]
  }
  async function chooseId(setting, path, what) {
    const answer = await api('GET', [path], { query: { fields: 'id', limit: 1000 } })
    return choose(setting, answer[path.replace('-', '_')].map(one => one.id), what)
  }
  const stockLocation = () => chooseId('STOCK_LOCATION_ID', 'stock-locations', 'stock locations')
  const salesChannel = () => chooseId('SALES_CHANNEL_ID', 'sales-channels', 'sales channels')
  const shippingProfile = () => chooseId('SHIPPING_PROFILE_ID', 'shipping-profiles', 'shipping profiles')
  async function currency() {
    const { stores } = await api('GET', ['stores'], { query: { fields: 'supported_currencies.currency_code' } })
    return choose('CURRENCY', stores[0].supported_currencies.map(one => one.currency_code), 'currencies')
  }

  async function readVariant(product_id, variant_id, fields) {
    const { product } = await api('GET', ['products', product_id], { query: { fields } })
    if (!product.variants.length) throw new Error('This product has no variants: add one in Medusa')
    const variant = variant_id ? product.variants.find(one => one.id === variant_id) : product.variants.length === 1 && product.variants[0]
    if (!variant) throw new Error(`Name one variant of this product: ${product.variants.map(one => `${one.id} (${one.title})`).join(', ')}`)
    return variant
  }

  /** The base price has no rule (a region, a group) and no quantity. Prices of a sale list are not in a variant's prices. */
  function basePrice(variant, code) {
    const found = variant.prices.filter(price => {
      if (!price.rules) throw new Error('Medusa did not say which prices have rules') // it is asked for `price_rules` and answers `rules`
      return price.currency_code === code && !Object.keys(price.rules).length && price.min_quantity == null && price.max_quantity == null
    })
    if (found.length > 1) throw new Error(`This variant has several base prices in ${code}: correct it in Medusa`)
    return found[0]
  }

  const product_id = id('The product: prod_…')
  const variant_id = id('The variant: variant_…. Only needed when the product has several').optional()
  const price = z.number().positive().describe('In major units: 279.5 means 279.50')
  const quantity = z.number().int().min(0)

  tool({
    name: 'create_product', roles: SHOPKEEPER, annotations: { destructiveHint: false },
    description: 'Create a product from photos, with one price and its stock. It is always a draft: nothing is published.',
    input: {
      title: z.string().regex(/\S/), subtitle: z.string().optional(), description: z.string().optional(), price, quantity: quantity.default(1),
      photos: z.array(z.string().min(1)).min(1).max(12).describe('File names in the photo folder, or names given by the upload address. The main photo first'),
    },
  }, async ({ title, subtitle, description, price, quantity, photos }) => {
    if (!settings.PHOTO_DIR) throw new Error('Set PHOTO_DIR, the only folder photos are read from')
    const [code, location_id, channel, shipping_profile_id] = await Promise.all([currency(), stockLocation(), salesChannel(), shippingProfile()])
    const form = new FormData()
    for (const name of photos) form.append('files', await readPhoto(settings.PHOTO_DIR, name, maxPhoto)) // all are read before anything is sent
    const { files } = await api('POST', ['uploads'], { body: form })
    let product
    try {
      ({ product } = await api('POST', ['products'], {
        query: { fields: 'id,variants.inventory_items.inventory_item_id' },
        body: {
          title, subtitle, description, status: 'draft', images: files.map(({ url }) => ({ url })), thumbnail: files[0].url,
          sales_channels: [{ id: channel }], shipping_profile_id, options: [{ title: 'Default', values: ['Default'] }],
          variants: [{ title: 'Default', options: { Default: 'Default' }, manage_inventory: true, prices: [{ currency_code: code, amount: price }] }],
        },
      }))
      await api('POST', ['inventory-items', product.variants[0].inventory_items[0].inventory_item_id, 'location-levels'], { body: { location_id, stocked_quantity: quantity } })
    }
    catch (error) { // leave nothing behind
      if (product) await api('DELETE', ['products', product.id]).catch(console.error)
      for (const file of files) await api('DELETE', ['uploads', file.id]).catch(console.error)
      throw error
    }
    return { id: product.id, title, status: 'draft', price, currency: code, quantity, photos: files.length }
  })

  tool({
    name: 'change_price', roles: SHOPKEEPER,
    description: 'Change the base price, in the shop\'s currency. Other currencies, regional prices, quantity prices and sales stay.',
    input: { id: product_id, variant_id, price },
  }, async ({ id, variant_id, price }) => {
    const code = await currency()
    const variant = await readVariant(id, variant_id, PRICES)
    const base = basePrice(variant, code)
    // Medusa replaces all prices of a variant: one that is not sent back with its ID is deleted.
    const others = variant.prices.filter(one => one !== base).map(one => ({ id: one.id, currency_code: one.currency_code, amount: one.amount }))
    await api('POST', ['products', id, 'variants', variant.id], { body: { prices: [...others, { id: base?.id, currency_code: code, amount: price }] } })
    return { id, variant_id: variant.id, currency: code, before: base?.amount ?? null, after: price }
  })

  tool({
    name: 'set_stock', roles: SHOPKEEPER, description: 'Set how many are in stock.',
    input: { id: product_id, variant_id, quantity },
  }, async ({ id, variant_id, quantity }) => {
    const location_id = await stockLocation()
    const variant = await readVariant(id, variant_id, STOCK)
    if (variant.inventory_items?.length !== 1) throw new Error(`This variant has ${variant.inventory_items?.length ?? 0} inventory items instead of one: set its stock in Medusa`)
    const { inventory } = variant.inventory_items[0]
    const level = inventory.location_levels?.find(one => one.location_id === location_id)
    const reserved = level?.reserved_quantity ?? 0
    if (quantity < reserved) throw new Error(`Not changed: ${reserved} are reserved by orders, so the stock cannot be ${quantity}`)
    const levels = ['inventory-items', inventory.id, 'location-levels']
    if (level) await api('POST', [...levels, location_id], { body: { stocked_quantity: quantity } })
    else await api('POST', levels, { body: { location_id, stocked_quantity: quantity } })
    return { id, variant_id: variant.id, before: level?.stocked_quantity ?? 0, after: quantity, reserved_by_orders: reserved }
  })

  tool({
    name: 'publish_product', roles: SHOPKEEPER, ask: true,
    description: 'Put a draft on sale. A person is asked first, and sees the title and the price: give them as they are now.',
    input: { id: product_id, title: z.string(), price: price.describe('The base price, in major units. With several variants, the lowest') },
  }, async ({ id, title, price }) => {
    const code = await currency()
    const { product } = await api('GET', ['products', id], { query: { fields: `title,status,${PRICES}` } })
    if (product.status !== 'draft') throw new Error(`Not published: this product is ${product.status}, not a draft`)
    const prices = product.variants.map(variant => basePrice(variant, code)?.amount)
    if (!prices.length) throw new Error('Not published: this product has no variants')
    if (prices.includes(undefined)) throw new Error(`Not published: a variant has no base price in ${code}, one for all regions`)
    const lowest = Math.min(...prices)
    if (product.title !== title || lowest !== price) throw new Error(`Not published. The product is "${product.title}" at ${lowest} ${code}: ask again with these`)
    await api('POST', ['products', id], { body: { status: 'published' } })
    return { id, title, price, status: 'published' }
  })

  tool({
    name: 'take_offline', roles: SHOPKEEPER, description: 'Take a product off sale. It becomes a draft again.',
    input: { id: product_id },
  }, async ({ id }) => {
    await api('POST', ['products', id], { body: { status: 'draft' } })
    return { id, status: 'draft' }
  })

  if (settings.PHOTO_DIR) post('/photos', SHOPKEEPER, request => savePhoto(settings.PHOTO_DIR, request, maxPhoto))

  return { ...server, api }
}
