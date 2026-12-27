// The Medusa layer: the operations to show, and written tools for what takes several calls.
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { createServer, ID, id, segment } from './general.mjs'
import { readPhoto, savePhoto } from './photos.mjs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const EVERYONE = ['reader', 'shopkeeper', 'owner']
const SHOPKEEPER = ['shopkeeper', 'owner']
const OWNER = ['owner']

const PRICES = 'variants.id,variants.title,variants.prices.id,variants.prices.amount,variants.prices.currency_code,variants.prices.min_quantity,variants.prices.max_quantity,variants.prices.price_rules.attribute,variants.prices.price_rules.value'
const STOCK = 'variants.id,variants.title,variants.inventory_items.inventory.id,variants.inventory_items.inventory.location_levels.location_id,variants.inventory_items.inventory.location_levels.stocked_quantity,variants.inventory_items.inventory.location_levels.reserved_quantity'
const MEASURES = 'variants.id,variants.title,variants.weight,variants.length,variants.width,variants.height'
const MEASURE = { exclusiveMinimum: 0, description: 'In the shop\'s own unit. Medusa defines none: the carrier\'s plugin decides. If you do not know the unit, ask' }
const IDS = { items: { type: 'string', pattern: ID.source } }
const TEXTS = 'id,title,subtitle,description,status'
const PAGE = { limit: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 } }
const ORDER = 'id,display_id,created_at,status,payment_status,fulfillment_status,currency_code,total' // nothing about the buyer
const ORDER_ITEMS = `${ORDER},items.title,items.quantity,items.unit_price`
const BUYER = `email,${['first_name', 'last_name', 'company', 'address_1', 'address_2', 'postal_code', 'city', 'province', 'country_code', 'phone'].map(field => `shipping_address.${field}`)}`
const PAYMENTS = 'payment_collections.payments.id,payment_collections.payments.amount,payment_collections.payments.captures.amount,payment_collections.payments.refunds.amount'
const DISCOUNT = 'id,code,is_automatic,is_tax_inclusive,status,application_method.type,application_method.value,application_method.currency_code,application_method.target_type,application_method.target_rules.attribute,application_method.target_rules.values.value,campaign.starts_at,campaign.ends_at,campaign.budget.limit,campaign.budget.used'
const PRODUCTS = { only: ['add', 'remove'], limits: { add: IDS, remove: IDS } }

// `missing`: fields that Medusa takes and its OpenAPI file forgets. scripts/openapi.mjs adds them to our excerpt.
export const operations = {
  GetProducts: { name: 'list_products', roles: EVERYONE, description: 'Search products by text or status.', only: ['q', 'status', 'limit', 'offset'], limits: PAGE, query: { fields: 'id,title,status,thumbnail' } },
  GetProductsId: { name: 'get_product', roles: EVERYONE, description: 'One product: texts, photos, variants, prices, stock, weight and size. Weight and size are in the shop\'s own units, which the carrier\'s plugin decides.', only: [], query: { fields: `${TEXTS},thumbnail,images.url,${PRICES},${STOCK},${MEASURES}` } },
  PostProductsId: { name: 'change_texts', roles: SHOPKEEPER, description: 'Change the title, subtitle or description of a product.', only: ['title', 'subtitle', 'description'], limits: { title: { pattern: '\\S' } }, query: { fields: TEXTS } },
  PostProductsIdVariantsVariant_id: { name: 'change_measures', roles: SHOPKEEPER, description: 'Set or correct the weight, length, width and height of a variant, for the parcel: get_product gives its ID. What is not sent stays. Check the answer: when the variant is not one of this product, Medusa changes nothing and does not say so.', only: ['weight', 'length', 'width', 'height'], limits: { weight: MEASURE, length: MEASURE, width: MEASURE, height: MEASURE }, query: { fields: `id,title,${MEASURES}` } },
  GetOrders: { name: 'list_orders', roles: EVERYONE, description: 'The latest orders, without the buyers\' details.', only: ['limit', 'offset'], limits: PAGE, query: { fields: ORDER, order: '-created_at' } },
  GetOrdersId: { name: 'get_order', roles: EVERYONE, description: 'One order and its items. Only the owner also gets the buyer\'s details and the payments.', only: [], query: { fields: ORDER_ITEMS }, queryOf: { owner: { fields: `${ORDER_ITEMS},${BUYER},${PAYMENTS}` } } },
  PostOrdersIdCancel: { name: 'cancel_order', roles: OWNER, ask: true, description: 'Cancel an order that was not sent. Medusa also refunds what was paid. Before you call, say in plain words which order it is (its number and what was bought) and how much goes back to the buyer.', only: [], query: { fields: ORDER } },
  PostPaymentsIdRefund: { name: 'refund_payment', roles: OWNER, ask: true, description: 'Refund all or part of a payment of an order: get_order gives its ID. Before you call, say in plain words which order it is (its number and what was bought), how much goes back to the buyer, and why.', only: ['amount', 'note'], required: ['amount'], limits: { amount: { description: 'In major units, in the currency of the order' }, note: { description: 'The reason' } }, query: { fields: 'id,amount,currency_code,captures.amount,refunds.amount,refunds.note' } },
  GetPromotions: { name: 'list_discounts', roles: OWNER, description: 'The discounts.', only: ['q', 'limit', 'offset'], limits: PAGE, query: { fields: DISCOUNT } },
  PostPromotions: {
    name: 'create_discount', roles: OWNER, ask: true,
    description: 'Create a discount. Before you call, say in plain words the code or that it is automatic, how much it takes off, on what, from when to when and how many times.',
    only: ['code', 'is_automatic', 'type', 'status', 'is_tax_inclusive', 'application_method', 'campaign'], required: ['status', 'is_tax_inclusive'],
    limits: {
      code: { description: 'What the buyer types. An automatic discount has one too, as its name' },
      type: { enum: ['standard'] },
      application_method: { description: 'On everything: { type, value, target_type: "order" }. On some products: { type, value, target_type: "items", allocation: "across", target_rules: [{ attribute: "items.product.id", operator: "in", values: [their IDs] }] }. `value` is a percentage, or with type "fixed" an amount in major units, taken once off the order, with its currency_code' },
      campaign: { description: 'Only for dates or a limit of uses: { name, campaign_identifier, starts_at, ends_at, budget: { type: "usage", limit } }. Use the code as the name and the identifier' },
    },
    missing: { status: { type: 'string', enum: ['active', 'draft'], description: 'A draft cannot be used' }, is_tax_inclusive: { type: 'boolean', description: 'For an amount: true when the shop\'s prices include tax. If false, Medusa takes the tax off on top of the amount' } },
    query: { fields: DISCOUNT },
  },
  PostPromotionsId: { name: 'stop_discount', roles: OWNER, ask: true, description: 'Stop a discount: it cannot be used any more. Before you call, say in plain words which discount it is: its code and what it takes off.', only: ['status'], required: ['status'], missing: { status: { type: 'string', enum: ['inactive'] } }, query: { fields: DISCOUNT } },
  GetCollections: { name: 'list_collections', roles: OWNER, description: 'The collections. A product is in one at most.', only: ['q', 'limit', 'offset'], limits: PAGE, query: { fields: 'id,title' } },
  PostCollections: { name: 'create_collection', roles: OWNER, description: 'Create a collection.', only: ['title'], query: { fields: 'id,title' } },
  PostCollectionsIdProducts: { name: 'change_collection_products', roles: OWNER, description: 'Put products in a collection, or take them out.', ...PRODUCTS, query: { fields: 'id,title' } },
  GetProductCategories: { name: 'list_categories', roles: OWNER, description: 'The categories. A product can be in several.', only: ['q', 'limit', 'offset'], limits: PAGE, query: { fields: 'id,name,is_active,parent_category_id' } },
  PostProductCategories: { name: 'create_category', roles: OWNER, description: 'Create a category.', only: ['name', 'is_active', 'parent_category_id'], limits: { is_active: { description: 'true to show it in the shop. Without it, it is hidden' }, parent_category_id: { pattern: ID.source } }, query: { fields: 'id,name,is_active,parent_category_id' } },
  PostProductCategoriesIdProducts: { name: 'change_category_products', roles: OWNER, description: 'Put products in a category, or take them out.', ...PRODUCTS, query: { fields: 'id,name' } },
}

/** A redirected POST becomes a GET, and a change would look done: a redirect is an error. */
const request = (url, init) => fetch(url, { ...init, redirect: 'error' }).catch(error => {
  throw error.cause?.message === 'unexpected redirect' ? new Error('Medusa redirects this request: check MEDUSA_URL') : error
})

export function createMedusaServer(settings) {
  const headers = { authorization: `Basic ${Buffer.from(`${settings.MEDUSA_API_KEY}:`).toString('base64')}` }
  const maxPhoto = settings.MAX_PHOTO_MB * 1024 * 1024

  const server = createServer({
    name: 'medusa-shop', version, operations, headers,
    instructions: 'Tools for a Medusa shop. Prices are in major units: 279.5 means 279.50. A new product is a draft until it is published.',
    spec: JSON.parse(readFileSync(new URL('./medusa-openapi.json', import.meta.url))),
    baseUrl: settings.MEDUSA_URL,
    fetch: (url, init) => request(String(url).replace(/([?&])status=/g, '$1status[]='), init), // Medusa refuses a list of one without the brackets
    roles: EVERYONE,
    tokens: Object.fromEntries(Object.entries({ reader: settings.READER_TOKEN, shopkeeper: settings.SHOPKEEPER_TOKEN, owner: settings.OWNER_TOKEN }).filter(([, token]) => token)),
    role: settings.MCP_ROLE,
    allowedOrigins: settings.ALLOWED_ORIGINS,
    callsPerMinute: settings.CALLS_PER_MINUTE,
  })
  const { tool, post } = server

  /** Calls Medusa's Admin API. `path` is a list, so that no part of the address can change the others. */
  async function api(method, path, { query = {}, body } = {}) {
    const isForm = body instanceof FormData
    const response = await request(`${settings.MEDUSA_URL}/admin/${path.map(segment).join('/')}?${new URLSearchParams(query)}`, {
      method,
      headers: { ...headers, ...(body && !isForm && { 'content-type': 'application/json' }) },
      body: isForm ? body : body && JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    })
    const answer = await response.json().catch(() => null) // null: not JSON, or cut
    if (!response.ok) throw new Error(`Medusa answered ${response.status}: ${answer?.message ?? response.statusText}`)
    if (!answer) throw new Error(`The answer to ${method} ${path.join('/')} cannot be read`)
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

  async function upload(names) {
    if (!settings.PHOTO_DIR) throw new Error('Set PHOTO_DIR, the only folder photos are read from')
    const form = new FormData()
    for (const name of names) form.append('files', await readPhoto(settings.PHOTO_DIR, name, maxPhoto)) // all are read before anything is sent
    return (await api('POST', ['uploads'], { body: form })).files
  }
  async function removeUploads(files) {
    for (const file of files) await api('DELETE', ['uploads', file.id]).catch(console.error)
  }

  const product_id = id('The product: prod_…')
  const variant_id = id('The variant: variant_…. Only needed when the product has several').optional()
  const price = z.number().positive().describe('In major units: 279.5 means 279.50')
  const measure = z.number().positive().describe(MEASURE.description).optional()
  const quantity = z.number().int().min(0)

  // Several requests: the photos are uploaded first, and the stock is set last.
  tool({
    name: 'create_product', roles: SHOPKEEPER, annotations: { destructiveHint: false },
    description: 'Create a product from photos, with one price and its stock. It is always a draft: nothing is published.',
    input: {
      title: z.string().regex(/\S/), subtitle: z.string().optional(), description: z.string().optional(), price, quantity: quantity.default(1),
      weight: measure, length: measure, width: measure, height: measure,
      photos: z.array(z.string().min(1)).min(1).max(12).describe('File names in the photo folder, or names given by the upload address. The main photo first'),
    },
  }, async ({ title, subtitle, description, price, quantity, weight, length, width, height, photos }) => {
    const [code, location_id, channel, shipping_profile_id] = await Promise.all([currency(), stockLocation(), salesChannel(), shippingProfile()])
    const files = await upload(photos)
    let product
    try {
      ({ product } = await api('POST', ['products'], {
        query: { fields: 'id,variants.inventory_items.inventory_item_id' },
        body: {
          title, subtitle, description, status: 'draft', images: files.map(({ url }) => ({ url })), thumbnail: files[0].url,
          sales_channels: [{ id: channel }], shipping_profile_id, options: [{ title: 'Default', values: ['Default'] }],
          variants: [{ title: 'Default', options: { Default: 'Default' }, manage_inventory: true, prices: [{ currency_code: code, amount: price }], weight, length, width, height }],
        },
      }))
      await api('POST', ['inventory-items', product.variants[0].inventory_items[0].inventory_item_id, 'location-levels'], { body: { location_id, stocked_quantity: quantity } })
    }
    catch (error) { // leave nothing behind
      if (product) await api('DELETE', ['products', product.id]).catch(console.error)
      await removeUploads(files)
      throw error
    }
    return { id: product.id, title, status: 'draft', price, currency: code, quantity, weight, length, width, height, photos: files.length }
  })

  // Several requests: Medusa deletes the prices that are not sent back, so they are read first.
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

  // Several requests: the stock belongs to an inventory item and a location, which are read first.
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

  // Several requests: Medusa publishes a product without a price, so it is read first.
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

  // One request, but `change_texts` already uses this operation, and an operation makes one tool.
  tool({
    name: 'take_offline', roles: SHOPKEEPER, description: 'Take a product off sale. It becomes a draft again.',
    input: { id: product_id },
  }, async ({ id }) => {
    await api('POST', ['products', id], { body: { status: 'draft' } })
    return { id, status: 'draft' }
  })

  // Several requests: Medusa takes the addresses of photos already uploaded, and new ones are files.
  tool({
    name: 'change_photos', roles: OWNER,
    description: 'Set the photos of a product, in this order. The others are removed from the product.',
    input: { id: product_id, photos: z.array(z.string().min(1)).min(1).max(50).describe('For a photo to keep, its address from get_product. For a new one, its file name in the photo folder or the name given by the upload address. The main photo first') },
  }, async ({ id, photos }) => {
    const { product } = await api('GET', ['products', id], { query: { fields: 'images.id,images.url' } })
    const kept = new Map(product.images.map(({ id, url }) => [url, { id, url }]))
    const names = photos.filter(photo => !kept.has(photo))
    const files = names.length ? await upload(names) : []
    const added = files.map(({ url }) => ({ url }))
    const images = photos.map(photo => kept.get(photo) ?? added.shift())
    try { await api('POST', ['products', id], { body: { images, thumbnail: images[0].url } }) }
    catch (error) { await removeUploads(files); throw error }
    return { id, photos: images.map(({ url }) => url) }
  })

  if (settings.PHOTO_DIR) post('/photos', SHOPKEEPER, request => savePhoto(settings.PHOTO_DIR, request, maxPhoto))

  return { ...server, api }
}
