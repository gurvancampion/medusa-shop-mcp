// The Medusa layer: the operations to show, and written tools for what takes several calls.
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { createServer, id, segment } from './general.mjs'
import { readPhoto, savePhoto } from './photos.mjs'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const EVERYONE = ['reader', 'shopkeeper', 'owner']
const SHOPKEEPER = ['shopkeeper', 'owner']
const OWNER = ['owner']

const PRICES = 'variants.id,variants.title,variants.prices.id,variants.prices.amount,variants.prices.currency_code,variants.prices.min_quantity,variants.prices.max_quantity,variants.prices.price_rules.attribute,variants.prices.price_rules.value'
const STOCK = 'variants.id,variants.title,variants.inventory_items.inventory.id,variants.inventory_items.inventory.location_levels.location_id,variants.inventory_items.inventory.location_levels.stocked_quantity,variants.inventory_items.inventory.location_levels.reserved_quantity'
const TEXTS = 'id,title,subtitle,description,status'
const PAGE = { limit: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 } }
const ORDER = 'id,display_id,created_at,status,payment_status,fulfillment_status,currency_code,total' // nothing about the buyer
const ORDER_ITEMS = `${ORDER},items.title,items.quantity,items.unit_price`
const PARCEL = `email,${['first_name', 'last_name', 'company', 'address_1', 'address_2', 'postal_code', 'city', 'province', 'country_code', 'phone'].map(field => `shipping_address.${field}`)}`
const DELIVERY = 'id,name,service_zone.name,price_type,prices.id,prices.amount,prices.currency_code,prices.price_rules.attribute,prices.price_rules.operator,prices.price_rules.value'
const DISCOUNT = 'id,code,is_automatic,status,limit,used,application_method.type,application_method.value,application_method.currency_code,application_method.target_type,application_method.target_rules.attribute,application_method.target_rules.values.value,campaign.starts_at,campaign.ends_at'

export const operations = {
  GetProducts: { name: 'list_products', roles: EVERYONE, description: 'Search products by text or status.', only: ['q', 'status', 'limit', 'offset'], limits: PAGE, query: { fields: 'id,title,status,thumbnail' } },
  GetProductsId: { name: 'get_product', roles: EVERYONE, description: 'One product: texts, photos, variants, prices and stock.', only: [], query: { fields: `${TEXTS},thumbnail,images.url,${PRICES},${STOCK}` } },
  PostProductsId: { name: 'change_texts', roles: SHOPKEEPER, description: 'Change the title, subtitle or description of a product.', only: ['title', 'subtitle', 'description'], limits: { title: { pattern: '\\S' } }, query: { fields: TEXTS } },
  GetOrders: { name: 'list_orders', roles: EVERYONE, description: 'The latest orders, without the buyers\' details.', only: ['limit', 'offset'], limits: PAGE, query: { fields: ORDER, order: '-created_at' } },
  GetOrdersId: { name: 'get_order', roles: EVERYONE, description: 'One order and its items. Only the owner also gets the buyer\'s details, to send the parcel.', only: [], query: { fields: ORDER_ITEMS }, queryOf: { owner: { fields: `${ORDER_ITEMS},${PARCEL},shipping_methods.name` } } },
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
    tokens: Object.fromEntries(Object.entries({ reader: settings.READER_TOKEN, shopkeeper: settings.SHOPKEEPER_TOKEN, owner: settings.OWNER_TOKEN }).filter(([, token]) => token)),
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
    const answer = await response.json().catch(() => null) // null: not JSON, or cut
    if (!response.ok) throw Object.assign(new Error(`Medusa answered ${response.status}: ${answer?.message ?? response.statusText}`), { status: response.status })
    if (!answer) throw new Error(`The answer to ${method} ${path.join('/')} cannot be read`) // without a status: it is not a refusal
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
  function basePrice({ prices }, code) {
    const found = prices.filter(price => {
      const rules = price.rules ?? price.price_rules // asked for `price_rules`, Medusa answers `rules` for a variant
      if (!rules) throw new Error('Medusa did not say which prices have rules')
      return price.currency_code === code && !Object.keys(rules).length && price.min_quantity == null && price.max_quantity == null
    })
    if (found.length > 1) throw new Error(`There are several base prices in ${code}: correct it in Medusa`)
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

  /** What was paid and not refunded yet. Rounded: 0.3 - 0.1 is not 0.2 for a computer. */
  const left = payments => {
    const sum = list => list.reduce((total, { amount }) => total + amount, 0)
    return Number(payments.reduce((total, { captures, refunds }) => total + sum(captures) - sum(refunds), 0).toFixed(3))
  }
  async function readOrder(id, number, fields) {
    const { order } = await api('GET', ['orders', id], { query: { fields: `display_id,${fields}` } })
    if (order.display_id !== number) throw new Error(`Nothing was done. This order is number ${order.display_id}: ask again with it`)
    return order
  }
  async function readPayments(id, number) {
    const { payment_collections } = await readOrder(id, number, 'payment_collections.payments.id,payment_collections.payments.captures.amount,payment_collections.payments.refunds.amount')
    return (payment_collections ?? []).flatMap(one => one.payments ?? [])
  }
  /** A call that moves money. It is sent once: without a clear refusal, nobody knows if it was done. */
  async function moveMoney(path, body) {
    try { await api('POST', path, { body }) }
    catch (error) {
      if (error.status < 500) throw error
      throw new Error(`No clear answer from Medusa, so this may have been done. Read the order with get_order before you try again (${error.message})`)
    }
  }

  const product_id = id('The product: prod_…')
  const variant_id = id('The variant: variant_…. Only needed when the product has several').optional()
  const photoList = z.array(z.string().min(1)).min(1)
  const photoNames = 'File names in the photo folder, or names given by the upload address. The main photo first'
  const price = z.number().positive().describe('In major units: 279.5 means 279.50')
  const quantity = z.number().int().min(0)

  tool({
    name: 'create_product', roles: SHOPKEEPER, annotations: { destructiveHint: false },
    description: 'Create a product from photos, with one price and its stock. It is always a draft: nothing is published.',
    input: {
      title: z.string().regex(/\S/), subtitle: z.string().optional(), description: z.string().optional(), price, quantity: quantity.default(1),
      photos: photoList.max(12).describe(photoNames),
    },
  }, async ({ title, subtitle, description, price, quantity, photos }) => {
    const [code, location_id, channel, shipping_profile_id] = await Promise.all([currency(), stockLocation(), salesChannel(), shippingProfile()])
    const files = await upload(photos)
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
      await removeUploads(files)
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

  const order_id = id('The order: order_…')
  const number = z.number().int().describe('The order\'s number, its display_id')

  tool({
    name: 'send_order', roles: OWNER, ask: true,
    description: 'Mark all the items of an order as sent. The shop may then write to the buyer. Only for a delivery handled by hand.',
    input: { id: order_id, number, tracking_number: z.string().min(1).optional(), tracking_link: z.url({ protocol: /^https?$/ }).optional() },
  }, async ({ id, number, tracking_number = '', tracking_link = '' }) => {
    const readParcels = async () => {
      const order = await readOrder(id, number, 'items.id,items.quantity,items.requires_shipping,items.detail.fulfilled_quantity,shipping_methods.shipping_option_id,fulfillments.id,fulfillments.shipped_at,fulfillments.canceled_at')
      return { ...order, parcels: order.fulfillments.filter(one => !one.shipped_at && !one.canceled_at) }
    }
    const order = await readParcels()
    const option = order.shipping_methods[0]?.shipping_option_id
    const { shipping_option } = option ? await api('GET', ['shipping-options', option], { query: { fields: 'provider_id' } }) : {}
    if (!shipping_option?.provider_id?.startsWith('manual_')) throw new Error('Not sent: the delivery of this order is not one handled by hand. Send it in Medusa\'s admin, where the carrier\'s label is made')
    const items = order.items.map(item => ({ ...item, quantity: item.quantity - item.detail.fulfilled_quantity })).filter(item => item.quantity > 0)
    if (!items.length && !order.parcels.length) throw new Error('Not sent: this order has nothing left to send')
    for (const shipped of [true, false]) { // Medusa wants what is shipped apart from what is not, such as a gift card
      const group = items.filter(item => item.requires_shipping === shipped).map(({ id, quantity }) => ({ id, quantity }))
      if (group.length) await api('POST', ['orders', id, 'fulfillments'], { body: { items: group } })
    }
    const labels = tracking_number || tracking_link ? [{ tracking_number, tracking_url: tracking_link, label_url: '' }] : []
    // Read again: a parcel prepared before, in Medusa or by a call that stopped here, is sent too.
    for (const parcel of (await readParcels()).parcels) await api('POST', ['orders', id, 'fulfillments', parcel.id, 'shipments'], { body: { items: [], labels } })
    return { id, number, status: 'sent', tracking_number, tracking_link }
  })

  tool({
    name: 'refund_order', roles: OWNER, ask: true, description: 'Refund all or part of what was paid for an order. The money goes back to the buyer.',
    input: { id: order_id, number, amount: price.describe('In major units, in the order\'s currency'), reason: z.string().regex(/\S/) },
  }, async ({ id, number, amount, reason }) => {
    const payments = await readPayments(id, number)
    if (!payments.length) throw new Error('Not refunded: nothing was paid for this order')
    const payment = payments.find(one => left([one]) >= amount) ?? payments[0] // when none is enough, Medusa refuses
    await moveMoney(['payments', payment.id, 'refund'], { amount, note: reason })
    return { id, number, refunded: amount, reason }
  })

  tool({
    name: 'cancel_order', roles: OWNER, ask: true, description: 'Cancel an order that was not sent. What was paid is refunded.',
    input: { id: order_id, number, refund: z.number().min(0).describe('What the buyer gets back: what was paid and not refunded yet, 0 when nothing was paid') },
  }, async ({ id, number, refund }) => {
    const paid = left(await readPayments(id, number))
    if (paid !== refund) throw new Error(`Not cancelled. The buyer gets back ${paid}: ask again with it`)
    await moveMoney(['orders', id, 'cancel'])
    return { id, number, status: 'canceled', refunded: refund }
  })

  const page = { limit: quantity.optional(), offset: quantity.optional() }

  tool({
    name: 'list_discounts', roles: OWNER, readOnly: true, description: 'The discounts, with their dates and uses.', input: page,
  }, query => api('GET', ['promotions'], { query: { ...query, fields: DISCOUNT } }))

  tool({
    name: 'create_discount', roles: OWNER, ask: true,
    description: 'Create a discount, active at once or from its start: a percentage or an amount, on everything or on some products.',
    input: {
      code: z.string().regex(/\S/).describe('What the buyer types. An automatic discount has one too, as its name'),
      automatic: z.boolean().default(false).describe('Applied without typing the code'),
      percentage: z.number().positive().max(100).optional(),
      amount: price.optional().describe('Taken once off the order, in the shop\'s currency and major units, with tax if the shop\'s prices have it'),
      products: z.array(z.strictObject({ id: product_id, title: z.string() })).min(1).optional().describe('Only these products. Without it, everything'),
      starts_at: z.iso.datetime({ offset: true }).optional(), ends_at: z.iso.datetime({ offset: true }).optional(),
      limit: z.number().int().positive().optional().describe('How many times it can be used in all. Not for an automatic discount'),
    },
  }, async ({ code, automatic, percentage, amount, products, starts_at, ends_at, limit }) => {
    if ((percentage === undefined) === (amount === undefined)) throw new Error('Give a percentage or an amount, one of the two')
    if (starts_at && ends_at && Date.parse(ends_at) <= Date.parse(starts_at)) throw new Error('Not created: the end is not after the start') // Medusa does not check it
    for (const { id, title } of products ?? []) {
      const { product } = await api('GET', ['products', id], { query: { fields: 'title' } })
      if (product.title !== title) throw new Error(`Not created. The product ${id} is "${product.title}": ask again with this title`)
    }
    const method = { type: 'percentage', value: percentage }
    let is_tax_inclusive
    if (amount) {
      Object.assign(method, { type: 'fixed', value: amount, currency_code: await currency() })
      const { price_preferences } = await api('GET', ['price-preferences'], { query: { attribute: 'currency_code', value: method.currency_code } })
      is_tax_inclusive = price_preferences[0]?.is_tax_inclusive // like the shop's prices: otherwise Medusa adds the tax to the amount
    }
    const { promotion } = await api('POST', ['promotions'], {
      query: { fields: DISCOUNT },
      body: {
        code, is_automatic: automatic, type: 'standard', status: 'active', limit, is_tax_inclusive,
        campaign: starts_at || ends_at ? { name: code, campaign_identifier: code, starts_at, ends_at } : undefined,
        application_method: { ...method, allocation: 'across', target_type: products ? 'items' : 'order', target_rules: products && [{ attribute: 'items.product.id', operator: 'in', values: products.map(one => one.id) }] },
      },
    })
    return promotion
  })

  tool({
    name: 'stop_discount', roles: OWNER, ask: true, description: 'Stop a discount: it cannot be used any more.',
    input: { id: id('The discount: promo_…'), code: z.string() },
  }, async ({ id, code }) => {
    const { promotion } = await api('GET', ['promotions', id], { query: { fields: 'code' } })
    if (promotion.code !== code) throw new Error(`Not stopped. This discount is "${promotion.code}": ask again with it`)
    await api('POST', ['promotions', id], { body: { status: 'inactive' } })
    return { id, code, status: 'inactive' }
  })

  tool({
    name: 'list_delivery_prices', roles: OWNER, readOnly: true, input: page,
    description: 'The delivery options and their prices. "flat" is a fixed price, "calculated" is worked out by the carrier for each order.',
  }, query => api('GET', ['shipping-options'], { query: { ...query, fields: DELIVERY } }))

  tool({
    name: 'change_delivery_price', roles: OWNER, ask: true,
    description: 'Change the flat base price of a delivery option, in the shop\'s currency. Other currencies, regional prices and prices with conditions stay.',
    input: { id: id('The delivery option: so_…'), name: z.string(), old_price: z.number().min(0), new_price: z.number().min(0) },
  }, async ({ id, name, old_price, new_price }) => {
    const code = await currency()
    const { shipping_option } = await api('GET', ['shipping-options', id], { query: { fields: DELIVERY } })
    if (shipping_option.price_type !== 'flat') throw new Error('Not changed: the carrier calculates this price')
    const base = basePrice(shipping_option, code)
    if (!base) throw new Error(`Not changed: this delivery option has no base price in ${code}`)
    if (shipping_option.name !== name || base.amount !== old_price) throw new Error(`Not changed. The delivery option is "${shipping_option.name}" at ${base.amount} ${code}: ask again with these`)
    // As for a variant, a price that is not sent back is deleted. With its currency, it would lose its conditions.
    await api('POST', ['shipping-options', id], { body: { prices: shipping_option.prices.map(one => ({ id: one.id, amount: one === base ? new_price : one.amount })) } })
    return { id, name, currency: code, before: old_price, after: new_price }
  })

  tool({
    name: 'change_photos', roles: OWNER,
    description: 'Set the photos of a product, in this order. Give the address of each photo to keep, from get_product, and the name of each new one. The others are removed from the product.',
    input: { id: product_id, photos: photoList.max(50).describe(`Addresses of its photos, or new ones. ${photoNames}`) },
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

  tool({
    name: 'list_collections', roles: OWNER, readOnly: true, description: 'The collections and the categories.',
  }, async () => {
    const [{ collections }, { product_categories }] = await Promise.all([
      api('GET', ['collections'], { query: { fields: 'id,title', limit: 1000 } }),
      api('GET', ['product-categories'], { query: { fields: 'id,name,parent_category_id', limit: 1000 } }),
    ])
    return { collections, categories: product_categories }
  })

  tool({
    name: 'set_collections', roles: OWNER, description: 'Put a product in a collection or in categories, which can be new.',
    input: {
      id: product_id, collection_id: id('The collection: pcol_…').optional(), new_collection: z.string().regex(/\S/).optional().describe('Title of a collection to create instead'),
      category_ids: z.array(id('A category: pcat_…')).optional().describe('All its categories: the others are taken away'), new_category: z.string().regex(/\S/).optional().describe('Name of a category to create and add'),
    },
  }, async ({ id, collection_id, new_collection, category_ids, new_category }) => {
    if (collection_id && new_collection) throw new Error('Give collection_id or new_collection, not both: a product has one collection')
    const { product } = await api('GET', ['products', id], { query: { fields: 'categories.id' } })
    let categories = category_ids ?? product.categories.map(one => one.id)
    // First what exists, which Medusa may refuse, so that nothing new is left behind.
    await api('POST', ['products', id], { body: { collection_id, categories: categories.map(id => ({ id })) } })
    if (new_collection) collection_id = (await api('POST', ['collections'], { body: { title: new_collection } })).collection.id
    if (new_category) categories = [...categories, (await api('POST', ['product-categories'], { body: { name: new_category, is_active: true } })).product_category.id]
    const answer = await api('POST', ['products', id], { query: { fields: 'id,collection.id,collection.title,categories.id,categories.name' }, body: { collection_id, categories: categories.map(id => ({ id })) } })
    return answer.product
  })

  if (settings.PHOTO_DIR) post('/photos', SHOPKEEPER, request => savePhoto(settings.PHOTO_DIR, request, maxPhoto))

  return { ...server, api }
}
