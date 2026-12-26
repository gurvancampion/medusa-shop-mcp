// Every tool and rule, on a real Medusa.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import sharp from 'sharp'
import { said, startServer, startStdio, stopAll, TOKENS } from './server.mjs'
import { startShop } from './shop.mjs'

const MADE_UP_BUYER = { email: 'made-up.buyer@example.com', address: { first_name: 'Madeup', last_name: 'Buyername', address_1: '1 Invented Street', city: 'Inventedtown', postal_code: '00000', country_code: 'fr', phone: '+33000000000' } }
const SHOPKEEPER_TOOLS = ['change_price', 'change_texts', 'create_product', 'publish_product', 'set_stock', 'take_offline']
const OWNER_TOOLS = ['cancel_order', 'change_delivery_price', 'change_photos', 'create_discount', 'list_collections', 'list_delivery_prices', 'list_discounts', 'refund_order', 'send_order', 'set_collections', 'stop_discount']
const READER_TOOLS = ['get_order', 'get_product', 'list_orders', 'list_products']

let shop, server, folder, settings, reader, shopkeeper, owner, piece

/** A made-up phone photo: on its side, in wide colours, with a place, a camera and a note. */
async function phonePhoto(type = 'jpeg') {
  const pixels = Buffer.alloc(80 * 40 * 3)
  for (let i = 0; i < 80 * 40; i++) pixels.set(i % 80 < 40 ? [230, 60, 40] : [40, 60, 230], i * 3) // red left, blue right
  return sharp(pixels, { raw: { width: 80, height: 40, channels: 3 } })
    .withIccProfile('p3').withMetadata({ orientation: 6 })
    .withExifMerge({ IFD0: { Make: 'MadeUpCamera' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '48/1 51/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '2/1 21/1 0/1' } })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><note>MadeUpPlace</note></x:xmpmeta>')
    .toFormat(type, { quality: 95 }).toBuffer()
}

before(async () => {
  shop = await startShop()
  folder = await mkdtemp(join(tmpdir(), 'photos-'))
  settings = { MEDUSA_URL: shop.url, MEDUSA_API_KEY: shop.key, PHOTO_DIR: folder }
  await writeFile(join(folder, 'phone.jpg'), await phonePhoto())
  server = await startServer(settings)
  reader = await server.client('reader')
  shopkeeper = await server.client('shopkeeper')
  owner = await server.client('owner')
})
after(async () => {
  await Promise.all([reader?.close(), shopkeeper?.close(), owner?.close()])
  stopAll()
  await shop?.stop()
  if (folder) await rm(folder, { recursive: true })
})

const newPiece = (title, more = {}) => ({ title, price: 120, quantity: 3, photos: ['phone.jpg'], ...more })
const readPiece = async id => (await shop.admin('GET', `products/${id}?fields=status,title,description,thumbnail,images.url,sales_channels.id,shipping_profile.id,variants.id,*variants.prices,variants.prices.price_rules.attribute,variants.prices.price_rules.value,variants.inventory_items.inventory.location_levels.stocked_quantity`)).product

test('a shop without a stock location: the answer says what to add', async () => {
  assert.match((await shopkeeper.use('create_product', newPiece('Too early'))).error, /no stock locations: add one/)
  await shop.admin('POST', 'stock-locations', { name: 'Made-up workshop' })
})

test('without a valid token: 401', async () => {
  const ask = (method, token) => fetch(`${server.url}/mcp`, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name: 'list_orders', arguments: {} } }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token && { authorization: `Bearer ${token}` }) },
  })
  for (const token of [undefined, 'wrong', `${TOKENS.reader}x`]) {
    for (const method of ['tools/list', 'tools/call']) assert.equal((await ask(method, token)).status, 401)
    assert.equal((await server.upload(await phonePhoto(), token ?? null)).status, 401)
    assert.equal((await fetch(`${server.url}/anything`, { headers: { authorization: `Bearer ${token}` } })).status, 401)
  }
  assert.equal((await ask('tools/list', TOKENS.reader)).status, 200)
  assert.deepEqual(await readdir(folder), ['phone.jpg'])
})

test('a product from a photo: a draft, with its price, stock, channel and profile', async () => {
  piece = await shopkeeper.use('create_product', newPiece('Made-up hat', { description: 'Not a real hat' }))
  assert.equal(piece.status, 'draft')
  const product = await readPiece(piece.id)
  assert.equal(product.status, 'draft')
  assert.equal(product.description, 'Not a real hat')
  assert.deepEqual(product.variants[0].prices.map(price => [price.currency_code, price.amount]), [['eur', 120]])
  assert.equal(product.variants[0].inventory_items[0].inventory.location_levels[0].stocked_quantity, 3)
  assert.equal(product.sales_channels.length, 1)
  assert.ok(product.shipping_profile.id)
  assert.equal(product.thumbnail, product.images[0].url)
})

test('photos arrive upright, with their colours, without place or camera: from the folder and by upload', async () => {
  for (const type of ['jpeg', 'png', 'webp']) {
    const original = await phonePhoto(type)
    const before = await sharp(original).metadata()
    assert.ok(before.exif && before.xmp && before.icc && before.orientation === 6, 'the made-up photo has what must go')
    await writeFile(join(folder, `folder.${type}`), original)
    const upload = await server.upload(original)
    assert.equal(upload.status, 200)
    const { photo } = await upload.json()

    const { id } = await shopkeeper.use('create_product', newPiece(`Photo ${type}`, { photos: [`folder.${type}`, photo] }))
    const { images } = await readPiece(id)
    assert.equal(images.length, 2)
    for (const { url } of images) {
      const arrived = Buffer.from(await (await fetch(url)).arrayBuffer())
      const { exif, xmp, iptc, comments, orientation, format, width, height, icc } = await sharp(arrived).metadata()
      assert.deepEqual({ exif, xmp, iptc, comments, orientation, format, width, height }, { exif: undefined, xmp: undefined, iptc: undefined, comments: undefined, orientation: undefined, format: type, width: 40, height: 80 })
      for (const secret of ['MadeUpCamera', 'MadeUpPlace', 'Exif', 'GPS']) assert.ok(!arrived.includes(secret), secret)
      assert.deepEqual(icc, before.icc)
      const seen = await sharp(arrived).raw().toBuffer() // both read through their colour profile
      const wanted = await sharp(original).autoOrient().raw().toBuffer()
      for (const at of [40 * 10 + 20, 40 * 70 + 20]) for (let c = 0; c < 3; c++) assert.ok(Math.abs(seen[at * 3 + c] - wanted[at * 3 + c]) <= 4, 'same colours')
    }
  }
})

test('wrong photos are refused, and nothing is sent to Medusa', async () => {
  const small = await startServer({ ...settings, MAX_PHOTO_MB: 0.01 })
  const client = await small.client('shopkeeper')
  const noise = await sharp({ create: { width: 200, height: 200, channels: 3, background: 'red', noise: { type: 'gaussian', mean: 128, sigma: 60 } } }).png().toBuffer()
  const jpeg = await phonePhoto()
  const wrong = { 'fake.jpg': Buffer.from('not a picture'), 'drawing.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'moving.gif': Buffer.from('GIF89a, made up'), 'empty.png': Buffer.alloc(0), 'damaged.jpg': jpeg.subarray(0, jpeg.length - 200), 'big.png': noise }
  const sent = await readdir(shop.uploads)
  const statuses = {}
  for (const [name, bytes] of Object.entries(wrong)) {
    await writeFile(join(folder, name), bytes)
    assert.ok((await client.use('create_product', newPiece('Refused', { photos: ['phone.jpg', name] }))).error, name)
    statuses[name] = (await small.upload(bytes)).status
  }
  assert.deepEqual(statuses, { 'fake.jpg': 415, 'drawing.svg': 415, 'moving.gif': 415, 'empty.png': 415, 'damaged.jpg': 422, 'big.png': 413 })

  await mkdir(join(folder, 'inside'))
  await symlink('/etc/hostname', join(folder, 'link.jpg'))
  for (const name of ['../secret.jpg', '/etc/hostname', 'link.jpg', 'missing.jpg', 'inside', '.', '..']) {
    assert.match((await client.use('create_product', newPiece('Refused', { photos: [name] }))).error, /No photo/, name)
  }
  assert.deepEqual(await readdir(shop.uploads), sent)
  await client.close()
  await small.stop()
})

test('a product that Medusa refuses leaves no photo behind', async () => {
  const sent = await readdir(shop.uploads)
  assert.match((await shopkeeper.use('create_product', newPiece('Made-up hat'))).error, /already exists/) // the same title gives the same address
  assert.deepEqual(await readdir(shop.uploads), sent)
})

test('a role neither sees nor can call the tools of another role', async () => {
  const names = async client => (await client.listTools()).tools.map(tool => tool.name).sort()
  assert.deepEqual(await names(reader), READER_TOOLS)
  assert.deepEqual(await names(shopkeeper), [...READER_TOOLS, ...SHOPKEEPER_TOOLS].sort())
  assert.deepEqual(await names(owner), [...READER_TOOLS, ...SHOPKEEPER_TOOLS, ...OWNER_TOOLS].sort())
  for (const name of OWNER_TOOLS) for (const client of [reader, shopkeeper]) assert.match((await client.use(name)).error, /Unknown tool/, name)
  const args = { create_product: newPiece('By the reader'), change_price: { id: piece.id, price: 1 }, set_stock: { id: piece.id, quantity: 9 }, publish_product: { id: piece.id, title: 'Made-up hat', price: 120 }, change_texts: { id: piece.id, title: 'x' }, take_offline: { id: piece.id } }
  for (const name of SHOPKEEPER_TOOLS) assert.match((await reader.use(name, args[name])).error, /Unknown tool/)
  assert.equal((await server.upload(await phonePhoto(), TOKENS.reader)).status, 404)
  assert.equal((await reader.use('get_product', { id: piece.id })).product.title, 'Made-up hat')
})

test('an ID that could change the address is refused', async () => {
  const bad = ['../orders', '..', '.', 'a/b', 'a%2F..%2Fusers', 'x?fields=*customer', 'x#y', 'a b', '', 'prod_1\n', ['prod_1'], 5, null, { a: 1 }]
  for (const id of bad) {
    const calls = { get_product: { id }, get_order: { id }, change_texts: { id, title: 'x' }, take_offline: { id }, change_price: { id, price: 1 }, set_stock: { id: piece.id, variant_id: id, quantity: 1 }, publish_product: { id, title: 'x', price: 1 } }
    for (const [name, args] of Object.entries(calls)) assert.match((await shopkeeper.use(name, args)).error, /valid ID|match pattern|expected string/, `${name} ${JSON.stringify(id)}`)
  }
})

test('unknown and hidden fields are refused, and wrong types too', async () => {
  const { id } = piece
  const calls = [
    ['change_texts', { id, status: 'published' }], ['change_texts', { id, title: 'x', variants: [] }], ['change_texts', { id, fields: '*' }], ['change_texts', { id, title: 5 }],
    ['list_orders', { fields: '*shipping_address' }], ['list_orders', { q: 'buyer' }], ['get_order', { id: 'order_1', fields: '*customer' }], ['list_products', { order: 'id' }], ['list_products', { status: 'draft' }],
    ['create_product', newPiece('x', { status: 'published' })], ['change_price', { id, price: 1, currency: 'usd' }], ['change_price', { id, price: -1 }], ['set_stock', { id, quantity: 1.5 }],
    ['publish_product', { id, title: 'Made-up hat', price: 120, force: true }], ['take_offline', { id, status: 'published' }],
  ]
  for (const [name, args] of calls) assert.ok((await shopkeeper.use(name, args)).error, `${name} ${JSON.stringify(args)}`)
  assert.equal((await readPiece(id)).status, 'draft')
})

test('an empty title and a negative limit are refused', async () => {
  for (const title of ['', '  ']) {
    assert.match((await shopkeeper.use('change_texts', { id: piece.id, title })).error, /title/)
    assert.match((await shopkeeper.use('create_product', newPiece(title))).error, /title/)
  }
  for (const wrong of [{ limit: -1 }, { offset: -1 }, { limit: 1.5 }]) for (const tool of ['list_products', 'list_orders']) assert.match((await reader.use(tool, wrong)).error, /limit|offset/, tool)
  assert.equal((await readPiece(piece.id)).title, 'Made-up hat')
})

test('texts, and the list of products', async () => {
  const { product } = await shopkeeper.use('change_texts', { id: piece.id, title: 'Made-up red hat', subtitle: 'Soft', description: 'Still not real' })
  assert.deepEqual([product.title, product.subtitle, product.description, product.status], ['Made-up red hat', 'Soft', 'Still not real', 'draft'])
  const titles = async args => (await reader.use('list_products', args)).products.map(one => one.title)
  assert.deepEqual(await titles({ status: ['draft'], q: 'red hat' }), ['Made-up red hat'])
  assert.deepEqual(await titles({ status: ['published'] }), [])
  assert.equal((await titles({ limit: 2 })).length, 2)
})

test('one price changes; a regional price, a quantity price, a dollar price and a sale list stay', async () => {
  const { stores: [store] } = await shop.admin('GET', 'stores')
  const { region } = await shop.admin('POST', 'regions', { name: 'Made-up region', currency_code: 'eur', countries: ['fr'] })
  const { variants: [variant] } = await readPiece(piece.id)
  await shop.admin('POST', `products/${piece.id}/variants/${variant.id}`, { prices: [
    { id: variant.prices[0].id, currency_code: 'eur', amount: 120 }, { currency_code: 'usd', amount: 135 },
    { currency_code: 'eur', amount: 110, rules: { region_id: region.id } }, { currency_code: 'eur', amount: 90, min_quantity: 10, max_quantity: 20 },
  ] })
  const { price_list } = await shop.admin('POST', 'price-lists', { title: 'Made-up sale', description: 'x', status: 'active', type: 'sale', prices: [{ variant_id: variant.id, currency_code: 'eur', amount: 80 }] })
  const picture = async () => {
    const prices = (await readPiece(piece.id)).variants[0].prices
    const list = (await shop.admin('GET', `price-lists/${price_list.id}?fields=status,prices.id,prices.amount`)).price_list
    return { sale: [list.status, list.prices.map(price => [price.id, price.amount])], prices: Object.fromEntries(prices.map(price => [price.id, [price.currency_code, price.amount, price.min_quantity, price.max_quantity, price.rules]])) }
  }
  const before = await picture()
  assert.equal(Object.keys(before.prices).length, 4)

  const changed = await shopkeeper.use('change_price', { id: piece.id, price: 99.5 })
  assert.deepEqual([changed.before, changed.after, changed.currency], [120, 99.5, 'eur'])
  const expected = structuredClone(before)
  expected.prices[variant.prices[0].id][1] = 99.5
  assert.deepEqual(await picture(), expected)

  // A second currency: the server asks which one, then changes only that one.
  await shop.admin('POST', `stores/${store.id}`, { supported_currencies: [{ currency_code: 'eur', is_default: true }, { currency_code: 'usd' }] })
  assert.match((await shopkeeper.use('change_price', { id: piece.id, price: 1 })).error, /several currencies: set CURRENCY to one of eur, usd/)
  const dollars = await startServer({ ...settings, CURRENCY: 'USD' })
  const client = await dollars.client('shopkeeper')
  assert.equal((await client.use('change_price', { id: piece.id, price: 140 })).before, 135)
  Object.values(expected.prices).find(price => price[0] === 'usd')[1] = 140
  assert.deepEqual(await picture(), expected)
  await client.close()
  await dollars.stop()
  await shop.admin('POST', `stores/${store.id}`, { supported_currencies: [{ currency_code: 'eur', is_default: true }] })
})

test('several channels, profiles or locations: the server asks for the setting', async () => {
  const { sales_channel } = await shop.admin('POST', 'sales-channels', { name: 'Second' })
  assert.match((await shopkeeper.use('create_product', newPiece('Which channel'))).error, /set SALES_CHANNEL_ID/)
  await shop.admin('DELETE', `sales-channels/${sales_channel.id}`)
  const { shipping_profile } = await shop.admin('POST', 'shipping-profiles', { name: 'Second', type: 'other' })
  assert.match((await shopkeeper.use('create_product', newPiece('Which profile'))).error, /set SHIPPING_PROFILE_ID/)
  await shop.admin('DELETE', `shipping-profiles/${shipping_profile.id}`)

  const { stock_location } = await shop.admin('POST', 'stock-locations', { name: 'Second' })
  assert.match((await shopkeeper.use('set_stock', { id: piece.id, quantity: 2 })).error, /set STOCK_LOCATION_ID/)
  const second = await startServer({ ...settings, STOCK_LOCATION_ID: stock_location.id })
  const client = await second.client('shopkeeper')
  assert.equal((await client.use('set_stock', { id: piece.id, quantity: 7 })).before, 0) // no stock there yet
  assert.equal((await client.use('set_stock', { id: piece.id, quantity: 8 })).before, 7)
  await client.close()
  await second.stop()
  const { inventory_items: [{ inventory_item_id }] } = (await shop.admin('GET', `products/${piece.id}?fields=variants.inventory_items.inventory_item_id`)).product.variants[0]
  await shop.admin('POST', `inventory-items/${inventory_item_id}/location-levels/${stock_location.id}`, { stocked_quantity: 0 })
  await shop.admin('DELETE', `stock-locations/${stock_location.id}`)
})

test('the stock', async () => {
  const answer = await shopkeeper.use('set_stock', { id: piece.id, quantity: 1 })
  assert.deepEqual([answer.before, answer.after], [3, 1])
  const { product } = await reader.use('get_product', { id: piece.id })
  assert.equal(product.variants[0].inventory_items[0].inventory.location_levels[0].stocked_quantity, 1)
})

test('the stock cannot go below what orders reserve', async () => {
  const { product } = await shop.admin('GET', `products/${piece.id}?fields=variants.inventory_items.inventory_item_id`)
  const { stock_locations: [{ id: location_id }] } = await shop.admin('GET', 'stock-locations')
  await shopkeeper.use('set_stock', { id: piece.id, quantity: 5 })
  const { reservation } = await shop.admin('POST', 'reservations', { inventory_item_id: product.variants[0].inventory_items[0].inventory_item_id, location_id, quantity: 3 })
  assert.match((await shopkeeper.use('set_stock', { id: piece.id, quantity: 2 })).error, /3 are reserved/)
  assert.deepEqual(await shopkeeper.use('set_stock', { id: piece.id, quantity: 3 }).then(({ before, after, reserved_by_orders }) => [before, after, reserved_by_orders]), [5, 3, 3])
  await shop.admin('DELETE', `reservations/${reservation.id}`)
})

test('a product without variants: the answer says so', async () => {
  const { product } = await shop.admin('POST', 'products', { title: 'Made-up nothing', options: [{ title: 'Size', values: ['S'] }] })
  const calls = { change_price: { price: 1 }, set_stock: { quantity: 1 }, publish_product: { title: 'Made-up nothing', price: 1 } }
  for (const [name, args] of Object.entries(calls)) assert.match((await shopkeeper.use(name, { id: product.id, ...args })).error, /has no variants/, name)
})

test('only a draft with a base price can be published', async () => {
  const { product } = await shop.admin('POST', 'products', { title: 'Made-up scarf', options: [{ title: 'Size', values: ['S'] }], variants: [{ title: 'S', options: { Size: 'S' }, prices: [{ currency_code: 'eur', amount: 20 }] }] })
  const publish = () => shopkeeper.use('publish_product', { id: product.id, title: 'Made-up scarf', price: 20 })
  for (const status of ['proposed', 'rejected', 'published']) {
    await shop.admin('POST', `products/${product.id}`, { status })
    assert.match((await publish()).error, new RegExp(`is ${status}, not a draft`))
    assert.equal((await readPiece(product.id)).status, status)
  }
  await shop.admin('POST', `products/${product.id}`, { status: 'draft' })
  const { regions: [region] } = await shop.admin('GET', 'regions')
  await shop.admin('POST', `products/${product.id}/variants/${product.variants[0].id}`, { prices: [{ currency_code: 'eur', amount: 20, rules: { region_id: region.id } }] })
  assert.match((await publish()).error, /no base price in eur/)
})

test('a product with several variants: the variant must be named', async () => {
  const { product } = await shop.admin('POST', 'products', { title: 'Made-up shirt', options: [{ title: 'Size', values: ['S', 'M'] }], variants: ['S', 'M'].map((size, i) => ({ title: size, options: { Size: size }, prices: [{ currency_code: 'eur', amount: 30 + i }] })) })
  const { error } = await shopkeeper.use('change_price', { id: product.id, price: 25 })
  for (const { id } of product.variants) assert.ok(error.includes(id))
  const medium = product.variants.find(one => one.title === 'M')
  assert.equal((await shopkeeper.use('change_price', { id: product.id, variant_id: medium.id, price: 25 })).before, 31)
  assert.ok((await shopkeeper.use('change_price', { id: piece.id, variant_id: medium.id, price: 1 })).error, 'a variant of another product')
  assert.match((await shopkeeper.use('publish_product', { id: product.id, title: 'Made-up shirt', price: 30 })).error, /at 25 eur/)
})

test('publish is marked for a person, and only goes through with what the shop holds; then take offline', async () => {
  const { tools } = await shopkeeper.listTools()
  assert.deepEqual(tools.filter(tool => tool._meta?.['anthropic/requiresUserInteraction']).map(tool => tool.name), ['publish_product'])
  assert.equal(tools.find(tool => tool.name === 'publish_product').annotations.destructiveHint, true)
  for (const wrong of [{ title: 'Another hat', price: 99.5 }, { title: 'Made-up red hat', price: 120 }]) assert.match((await shopkeeper.use('publish_product', { id: piece.id, ...wrong })).error, /Not published/)
  assert.equal((await readPiece(piece.id)).status, 'draft')
  await shopkeeper.use('publish_product', { id: piece.id, title: 'Made-up red hat', price: 99.5 })
  assert.equal((await readPiece(piece.id)).status, 'published')
  await shopkeeper.use('take_offline', { id: piece.id })
  assert.equal((await readPiece(piece.id)).status, 'draft')
})

test('orders are shown without the buyer', async () => {
  const { regions: [region] } = await shop.admin('GET', 'regions')
  const { sales_channels: [channel] } = await shop.admin('GET', 'sales-channels')
  const { draft_order } = await shop.admin('POST', 'draft-orders', { email: MADE_UP_BUYER.email, region_id: region.id, sales_channel_id: channel.id, shipping_address: MADE_UP_BUYER.address, billing_address: MADE_UP_BUYER.address, items: [{ title: 'Made-up item', quantity: 2, unit_price: 12 }], shipping_methods: [] })
  await shop.admin('POST', `draft-orders/${draft_order.id}/convert-to-order`)
  const list = await reader.use('list_orders')
  assert.equal(list.orders.length, 1)
  const one = await reader.use('get_order', { id: draft_order.id })
  assert.deepEqual([one.order.items[0].title, one.order.items[0].quantity, one.order.total], ['Made-up item', 2, 24])
  // A client may leave the arguments out altogether.
  const bare = await reader.callTool({ name: 'list_orders' })
  for (const answer of [list, one, bare]) for (const detail of [MADE_UP_BUYER.email, ...Object.values(MADE_UP_BUYER.address).filter(value => value.length > 2), 'customer', 'address']) assert.ok(!JSON.stringify(answer).includes(detail), detail)
})

/** An order of the made-up buyer, with a delivery option when one is given, and paid when `paid`. */
async function newOrder({ option, paid = true, items = [{ title: 'Made-up item', quantity: 2, unit_price: 12 }] } = {}) {
  const { regions: [region] } = await shop.admin('GET', 'regions')
  const { sales_channels: [channel] } = await shop.admin('GET', 'sales-channels')
  const { draft_order } = await shop.admin('POST', 'draft-orders', { email: MADE_UP_BUYER.email, region_id: region.id, sales_channel_id: channel.id, shipping_address: MADE_UP_BUYER.address, billing_address: MADE_UP_BUYER.address, items, shipping_methods: option ? [{ name: 'Made-up delivery', shipping_option_id: option.id, amount: 0 }] : [] })
  const { order } = await shop.admin('POST', `draft-orders/${draft_order.id}/convert-to-order`)
  if (paid) {
    const { payment_collection } = await shop.admin('POST', 'payment-collections', { order_id: order.id, amount: 24 })
    await shop.admin('POST', `payment-collections/${payment_collection.id}/mark-as-paid`, { order_id: order.id })
  }
  return { id: order.id, number: order.display_id }
}
const readOrder = async ({ id }) => (await owner.use('get_order', { id })).order

let byHand, byCarrier
test('delivery prices: one flat price changes, the others stay; a calculated price is shown, and refused', async () => {
  const { regions: [region] } = await shop.admin('GET', 'regions')
  const { stock_locations: [location] } = await shop.admin('GET', 'stock-locations')
  const { shipping_profiles: [profile] } = await shop.admin('GET', 'shipping-profiles')
  for (const provider of ['manual_manual', 'carrier_made-up']) await shop.admin('POST', `stock-locations/${location.id}/fulfillment-providers`, { add: [provider] })
  const { sales_channels: [channel] } = await shop.admin('GET', 'sales-channels')
  await shop.admin('POST', `stock-locations/${location.id}/sales-channels`, { add: [channel.id] })
  const zones = await shop.admin('POST', `stock-locations/${location.id}/fulfillment-sets?fields=fulfillment_sets.id`, { name: 'Made-up delivery', type: 'shipping' })
  const { fulfillment_set } = await shop.admin('POST', `fulfillment-sets/${zones.stock_location.fulfillment_sets[0].id}/service-zones`, { name: 'France', geo_zones: [{ type: 'country', country_code: 'fr' }] })
  const add = async more => (await shop.admin('POST', 'shipping-options', { service_zone_id: fulfillment_set.service_zones[0].id, shipping_profile_id: profile.id, type: { label: 'x', code: 'x', description: 'x' }, ...more })).shipping_option
  byHand = await add({ name: 'By hand', price_type: 'flat', provider_id: 'manual_manual', prices: [
    { currency_code: 'eur', amount: 5 }, { currency_code: 'usd', amount: 6 }, { region_id: region.id, amount: 4 }, { currency_code: 'eur', amount: 0, rules: [{ attribute: 'item_total', operator: 'gte', value: 100 }] },
  ] })
  byCarrier = await add({ name: 'By carrier', price_type: 'calculated', provider_id: 'carrier_made-up', data: { id: 'parcel' }, prices: [] })

  const read = async () => Object.fromEntries((await owner.use('list_delivery_prices')).shipping_options.map(one => [one.name, one]))
  const picture = option => Object.fromEntries(option.prices.map(price => [price.id, [price.currency_code, price.amount, price.price_rules]]))
  const before = await read()
  assert.deepEqual([before['By hand'].price_type, before['By carrier'].price_type], ['flat', 'calculated'])
  assert.equal(before['By hand'].service_zone.name, 'France')
  const expected = picture(before['By hand'])
  assert.equal(Object.keys(expected).length, 4)

  const right = { id: byHand.id, name: 'By hand', old_price: 5, new_price: 5.5 }
  for (const wrong of [{ name: 'Another' }, { old_price: 4 }]) assert.match((await owner.use('change_delivery_price', { ...right, ...wrong })).error, /"By hand" at 5 eur/)
  assert.match((await owner.use('change_delivery_price', { id: byCarrier.id, name: 'By carrier', old_price: 7, new_price: 1 })).error, /carrier calculates/)
  assert.deepEqual(picture((await read())['By hand']), expected)
  const changed = await owner.use('change_delivery_price', right)
  assert.deepEqual([changed.before, changed.after], [5, 5.5])
  Object.values(expected).find(([code, amount]) => code === 'eur' && amount === 5)[1] = 5.5
  assert.deepEqual(picture((await read())['By hand']), expected)
})

test('only the owner gets the buyer\'s details', async () => {
  const order = await newOrder({ option: byHand })
  await owner.use('send_order', { ...order, tracking_number: 'MADEUP' })
  const { email, shipping_address, payment_collections: [paid] } = await readOrder(order)
  assert.equal(email, MADE_UP_BUYER.email)
  assert.deepEqual(Object.fromEntries(Object.keys(MADE_UP_BUYER.address).map(key => [key, shipping_address[key]])), MADE_UP_BUYER.address)
  assert.deepEqual([paid.captured_amount, paid.refunded_amount], [24, 0])
  for (const client of [reader, shopkeeper]) for (const answer of [await client.use('get_order', { id: order.id }), await client.use('list_orders')]) {
    assert.ok(!answer.error)
    for (const detail of [MADE_UP_BUYER.email, ...Object.values(MADE_UP_BUYER.address).filter(value => value.length > 2), 'address', 'email', 'MADEUP']) assert.ok(!JSON.stringify(answer).includes(detail), detail)
  }
})

test('refunds: a part, not more than was paid, then the rest', async () => {
  const order = await newOrder()
  const refund = more => owner.use('refund_order', { ...order, amount: 4.5, reason: 'Made-up scratch', ...more })
  assert.match((await refund({ number: order.number + 1 })).error, new RegExp(`is number ${order.number}`))
  assert.match((await refund({ amount: 24.01 })).error, /more than the captured amount/)
  assert.ok((await refund({ amount: 0 })).error)
  assert.ok((await refund({ reason: ' ' })).error)
  assert.equal((await readOrder(order)).payment_collections[0].refunded_amount, 0)
  assert.equal((await refund()).refunded, 4.5)
  const { payment_collections: [{ refunded_amount }] } = await readOrder(order)
  assert.equal(refunded_amount, 4.5)
  const { payments } = await shop.admin('GET', 'payments?fields=refunds.note&limit=100')
  assert.ok(payments.some(({ refunds }) => refunds.some(({ note }) => note === 'Made-up scratch')))
  assert.match((await refund({ amount: 20 })).error, /more than the captured amount/)
  assert.equal((await refund({ amount: 19.5 })).refunded, 19.5)
  assert.equal((await readOrder(order)).payment_status, 'refunded')
  assert.match((await owner.use('refund_order', { ...await newOrder({ paid: false }), amount: 1, reason: 'x' })).error, /nothing was paid/)
})

test('a refund or a cancellation whose answer is lost is sent once, and says to read the order', async () => {
  const order = await newOrder()
  const sent = []
  // Between the server and the shop: passes everything on, but cuts the answer to a money call.
  const between = createServer(async (incoming, outgoing) => {
    const chunks = await incoming.toArray()
    const answer = await fetch(shop.url + incoming.url, { method: incoming.method, headers: { authorization: incoming.headers.authorization, 'content-type': 'application/json' }, body: chunks.length ? Buffer.concat(chunks) : undefined })
    const text = await answer.text()
    if (incoming.method === 'GET') return outgoing.writeHead(answer.status, { 'content-type': 'application/json' }).end(text)
    sent.push([incoming.url.split('/').pop().replace('?', ''), answer.status])
    outgoing.destroy()
  }).listen(0, '127.0.0.1')
  await once(between, 'listening')
  const lossy = await startServer({ ...settings, MEDUSA_URL: `http://127.0.0.1:${between.address().port}` })
  const client = await lossy.client('owner')
  assert.match((await client.use('refund_order', { ...order, amount: 4, reason: 'x' })).error, /may have been done. Read the order/)
  assert.equal((await readOrder(order)).payment_collections[0].refunded_amount, 4)
  assert.match((await client.use('cancel_order', { ...order, refund: 20 })).error, /may have been done. Read the order/)
  assert.equal((await readOrder(order)).status, 'canceled')
  assert.deepEqual(sent, [['refund', 200], ['cancel', 200]])
  await client.close()
  await lossy.stop()
  between.close()
})

test('a 200 that is not JSON, or is cut, is not a success', async () => {
  let body
  const order = { display_id: 1, payment_collections: [{ payments: [{ id: 'pay_1', captures: [{ amount: 5 }], refunds: [] }] }] }
  const madeUp = createServer((incoming, outgoing) => outgoing.end(incoming.method === 'GET' ? JSON.stringify({ order }) : body)).listen(0, '127.0.0.1')
  await once(madeUp, 'listening')
  const broken = await startServer({ ...settings, MEDUSA_URL: `http://127.0.0.1:${madeUp.address().port}` })
  const client = await broken.client('owner')
  for (body of ['<html>Back soon</html>', '{"payment":{"id":']) {
    assert.match((await client.use('refund_order', { id: 'order_1', number: 1, amount: 5, reason: 'x' })).error, /No clear answer from Medusa/)
    assert.match((await client.use('cancel_order', { id: 'order_1', number: 1, refund: 5 })).error, /No clear answer from Medusa/)
    const { error } = await client.use('take_offline', { id: 'prod_1' })
    assert.match(error, /cannot be read/)
    assert.doesNotMatch(error, /No clear answer/)
  }
  await client.close()
  await broken.stop()
  madeUp.close()
})

test('an order is sent once, with its tracking, and can no longer be cancelled', async () => {
  const { variants: [variant] } = await readPiece(piece.id)
  await shopkeeper.use('set_stock', { id: piece.id, quantity: 5 })
  await shop.admin('POST', `products/${piece.id}`, { status: 'published' })
  const order = await newOrder({ option: byHand, items: [{ variant_id: variant.id, quantity: 2, unit_price: 12 }, { title: 'Made-up ribbon', quantity: 1, unit_price: 0 }] })
  const tracking = { tracking_number: 'MADEUP123', tracking_link: 'https://carrier.example/MADEUP123' }
  assert.match((await owner.use('send_order', { ...order, number: 0 })).error, /is number/)
  assert.ok((await owner.use('send_order', { ...order, tracking_link: 'javascript:alert(1)' })).error)
  assert.equal((await readOrder(order)).fulfillment_status, 'not_fulfilled')
  assert.equal((await owner.use('send_order', { ...order, ...tracking })).status, 'sent')
  assert.equal((await readOrder(order)).fulfillment_status, 'shipped')
  const { order: { fulfillments } } = await shop.admin('GET', `orders/${order.id}?fields=fulfillments.labels.tracking_number,fulfillments.labels.tracking_url`)
  assert.deepEqual(fulfillments.map(one => one.labels.map(label => [label.tracking_number, label.tracking_url])), [[Object.values(tracking)], [Object.values(tracking)]])
  assert.equal((await readPiece(piece.id)).variants[0].inventory_items[0].inventory.location_levels[0].stocked_quantity, 3)
  assert.match((await owner.use('send_order', order)).error, /nothing left to send/)
  assert.match((await owner.use('cancel_order', { ...order, refund: 24 })).error, /fulfillments must be canceled/)
  assert.equal((await readOrder(order)).status, 'pending')
})

test('a parcel prepared in Medusa is sent, without tracking', async () => {
  const order = await newOrder({ option: byHand })
  const { order: { items: [item] } } = await shop.admin('GET', `orders/${order.id}`)
  await shop.admin('POST', `orders/${order.id}/fulfillments`, { items: [{ id: item.id, quantity: 1 }] })
  assert.equal((await owner.use('send_order', order)).status, 'sent')
  assert.equal((await readOrder(order)).fulfillment_status, 'shipped')
})

test('an order for a carrier, or without a delivery, is not sent from here', async () => {
  for (const option of [byCarrier, undefined]) {
    const order = await newOrder({ option })
    assert.match((await owner.use('send_order', order)).error, /not one handled by hand/)
    assert.equal((await readOrder(order)).fulfillment_status, 'not_fulfilled')
  }
})

test('an order that was not sent is cancelled, and what was paid goes back', async () => {
  const order = await newOrder()
  assert.match((await owner.use('cancel_order', { ...order, refund: 0 })).error, /gets back 24/)
  assert.match((await owner.use('cancel_order', { ...order, number: 0, refund: 24 })).error, /is number/)
  assert.equal((await readOrder(order)).status, 'pending')
  await owner.use('refund_order', { ...order, amount: 3.9, reason: 'x' })
  assert.equal((await owner.use('cancel_order', { ...order, refund: 20.1 })).status, 'canceled')
  const { status, payment_collections: [{ refunded_amount }] } = await readOrder(order)
  assert.deepEqual([status, refunded_amount], ['canceled', 24])
  assert.match((await owner.use('cancel_order', { ...order, refund: 0 })).error, /canceled/i)
  assert.equal((await owner.use('cancel_order', { ...await newOrder({ paid: false }), refund: 0 })).status, 'canceled')
})

test('discounts: a percentage or an amount, on everything or some products, with dates and a limit; then stopped', async () => {
  const { title } = await readPiece(piece.id)
  const products = [{ id: piece.id, title }]
  const create = args => owner.use('create_discount', { code: 'MADEUP', ...args })
  const dates = { starts_at: '2030-01-01T00:00:00Z', ends_at: '2030-02-01T00:00:00+01:00' }
  const refused = [
    [{}, /one of the two/], [{ percentage: 10, amount: 10 }, /one of the two/], [{ percentage: 101 }, /percentage/], [{ percentage: 10, limit: 0 }, /limit/],
    [{ percentage: 10, starts_at: dates.ends_at, ends_at: dates.starts_at }, /end is not after the start/], [{ percentage: 10, ends_at: 'tomorrow' }, /ends_at/],
    [{ percentage: 10, automatic: true, limit: 5 }, /cannot have a usage limit/], [{ percentage: 10, products: [{ id: piece.id, title: 'Another' }] }, /ask again with this title/],
  ]
  for (const [args, reason] of refused) assert.match((await create(args)).error, reason, JSON.stringify(args))
  assert.equal((await owner.use('list_discounts')).promotions.length, 0)

  const some = await create({ percentage: 10, products, limit: 5, ...dates })
  assert.deepEqual([some.status, some.limit, some.application_method.value, some.application_method.target_rules[0].values[0].value], ['active', 5, 10, piece.id])
  assert.deepEqual([some.campaign.starts_at, some.campaign.ends_at], ['2030-01-01T00:00:00.000Z', '2030-01-31T23:00:00.000Z'])
  assert.match((await create({ percentage: 10 })).error, /already exists/)
  const all = await create({ code: 'Made-up welcome', automatic: true, amount: 5 })
  assert.deepEqual([all.is_automatic, all.application_method.type, all.application_method.currency_code, all.application_method.target_type], [true, 'fixed', 'eur', 'order'])
  assert.equal((await owner.use('list_discounts', { limit: 1 })).promotions.length, 1)

  assert.match((await owner.use('stop_discount', { id: some.id, code: 'OTHER' })).error, /is "MADEUP"/)
  assert.equal((await owner.use('stop_discount', { id: some.id, code: 'MADEUP' })).status, 'inactive')
  assert.deepEqual(Object.fromEntries((await owner.use('list_discounts')).promotions.map(one => [one.code, one.status])), { MADEUP: 'inactive', 'Made-up welcome': 'active' })
  await owner.use('stop_discount', { id: all.id, code: all.code })
})

test('an amount comes off a cart as the shop shows it, on everything or on the chosen product', async () => {
  const { regions: [region] } = await shop.admin('GET', 'regions')
  await shop.admin('POST', 'tax-regions', { country_code: 'fr', provider_id: 'tp_system', default_tax_rate: { name: 'VAT', code: 'vat', rate: 20 } })
  const { price_preferences } = await shop.admin('GET', 'price-preferences?attribute=currency_code&value=eur')
  if (price_preferences[0]) await shop.admin('POST', `price-preferences/${price_preferences[0].id}`, { is_tax_inclusive: true })
  else await shop.admin('POST', 'price-preferences', { attribute: 'currency_code', value: 'eur', is_tax_inclusive: true })
  const { api_key } = await shop.admin('POST', 'api-keys', { title: 'Made-up store', type: 'publishable' })
  const { sales_channels: [channel] } = await shop.admin('GET', 'sales-channels')
  await shop.admin('POST', `api-keys/${api_key.id}/sales-channels`, { add: [channel.id] })
  const store = async (path, body) => (await fetch(`${shop.url}/store/${path}`, { method: 'POST', headers: { 'x-publishable-api-key': api_key.token, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()
  const made = async title => {
    const { id } = await shopkeeper.use('create_product', newPiece(title, { price: 60 }))
    await shopkeeper.use('publish_product', { id, title, price: 60 })
    return { id, title, variant_id: (await readPiece(id)).variants[0].id }
  }
  const [one, other] = [await made('Made-up glove'), await made('Made-up sock')]
  const { id, title } = one
  const discount = await owner.use('create_discount', { code: 'TEN', amount: 10 })
  const chosen = await owner.use('create_discount', { code: 'HALF', percentage: 50, products: [{ id, title }] })
  const total = async (code, ...items) => (await store('carts', { region_id: region.id, shipping_address: { country_code: 'fr' }, items: items.map(({ variant_id }) => ({ variant_id, quantity: 1 })), promo_codes: [code] })).cart.total
  assert.equal(await total('TEN', one, other), 110)
  assert.equal(await total('HALF', one, other), 90)
  assert.equal(await total('HALF', other), 60)
  await owner.use('stop_discount', { id: discount.id, code: 'TEN' })
  assert.equal(await total('TEN', one, other), 120)
  await owner.use('stop_discount', { id: chosen.id, code: 'HALF' })
})

test('photos are added, removed and put in order', async () => {
  const change = photos => owner.use('change_photos', { id: piece.id, photos })
  const readImages = async () => (await shop.admin('GET', `products/${piece.id}?fields=images.id,images.url`)).product.images
  const [{ id: first, url }] = await readImages()
  const { photos: [added, kept] } = await change(['phone.jpg', url])
  assert.equal(kept, url)
  let product = await readPiece(piece.id)
  assert.deepEqual([product.thumbnail, product.images.map(one => one.url)], [added, [added, url]])
  assert.equal((await fetch(added)).status, 200)
  await change([url, added])
  product = await readPiece(piece.id)
  assert.deepEqual([product.thumbnail, product.images.map(one => one.url), (await readImages())[0].id], [url, [url, added], first])
  const files = await readdir(shop.uploads)
  for (const wrong of [[], ['missing.jpg'], [url, 'https://elsewhere.example/x.jpg'], ['phone.jpg', '../phone.jpg']]) assert.ok((await change(wrong)).error, wrong.join())
  assert.deepEqual(await readdir(shop.uploads), files)
  await change([added])
  assert.deepEqual((await readPiece(piece.id)).images.map(one => one.url), [added])
})

test('a product goes in a collection and in categories, new or not', async () => {
  const set = args => owner.use('set_collections', { id: piece.id, ...args })
  const made = await set({ new_collection: 'Made-up winter', new_category: 'Made-up hats' })
  assert.deepEqual([made.collection.title, made.categories.map(one => one.name)], ['Made-up winter', ['Made-up hats']])
  const more = await set({ new_category: 'Made-up wool' })
  assert.deepEqual([more.collection.title, more.categories.length], ['Made-up winter', 2])
  const { collections, categories } = await owner.use('list_collections')
  assert.deepEqual([collections.map(one => one.title), categories.map(one => one.name).sort()], [['Made-up winter'], ['Made-up hats', 'Made-up wool']])
  const only = await set({ category_ids: [made.categories[0].id], collection_id: collections[0].id })
  assert.deepEqual([only.collection.title, only.categories.map(one => one.name)], ['Made-up winter', ['Made-up hats']])
  assert.match((await set({ collection_id: collections[0].id, new_collection: 'x' })).error, /not both/)
  for (const wrong of [{ category_ids: ['pcat_none'] }, { collection_id: 'pcol_none' }]) assert.ok((await set({ ...wrong, new_category: 'Left behind', new_collection: wrong.collection_id ? undefined : 'Left behind' })).error, JSON.stringify(wrong))
  assert.deepEqual(await owner.use('list_collections'), { collections, categories })
})

test('the new tools: the mark, the IDs, unknown fields and the rules of an extension', async () => {
  const { tools } = await owner.listTools()
  assert.deepEqual(tools.filter(tool => tool._meta?.['anthropic/requiresUserInteraction']).map(tool => tool.name).sort(), ['cancel_order', 'change_delivery_price', 'create_discount', 'publish_product', 'refund_order', 'send_order', 'stop_discount'])
  const id = 'x_1'
  const right = {
    send_order: { id, number: 1 }, refund_order: { id, number: 1, amount: 1, reason: 'x' }, cancel_order: { id, number: 1, refund: 1 }, stop_discount: { id, code: 'x' }, create_discount: { code: 'x', percentage: 1, products: [{ id, title: 'x' }] },
    change_delivery_price: { id, name: 'x', old_price: 1, new_price: 1 }, change_photos: { id, photos: ['phone.jpg'] }, set_collections: { id }, list_discounts: {}, list_delivery_prices: {}, list_collections: {},
  }
  assert.deepEqual(Object.keys(right).sort(), OWNER_TOOLS)
  const file = join(folder, 'closed.mjs')
  await writeFile(file, `export default ({ rule }) => { for (const name of ${JSON.stringify(OWNER_TOOLS)}) rule(name, () => { throw new Error('Closed by a rule') }) }`)
  const extended = await startServer({ ...settings, EXTENSION: file })
  const client = await extended.client('owner')
  for (const [name, args] of Object.entries(right)) {
    assert.match((await client.use(name, args)).error, /Closed by a rule/, name)
    assert.match((await owner.use(name, { ...args, more: 1 })).error, /Unrecognized key/, name)
    if (args.id) for (const bad of ['../orders', 'a/b', 'x?fields=*', '']) assert.match((await owner.use(name, { ...args, id: bad })).error, /valid ID/, name)
  }
  for (const [name, args] of [['create_discount', { code: 'x', percentage: 1, products: [{ id: '../x', title: 'x' }] }], ['set_collections', { id, collection_id: '../x' }], ['set_collections', { id, category_ids: ['../x'] }]]) assert.match((await owner.use(name, args)).error, /valid ID/, name)
  await client.close()
  await extended.stop()
})

test('the limit of calls is per token, and counts uploads', async () => {
  const limited = await startServer({ ...settings, CALLS_PER_MINUTE: 3 })
  const [a, b] = [await limited.client('shopkeeper'), await limited.client('reader')]
  assert.equal((await limited.upload(await phonePhoto())).status, 200)
  for (let i = 0; i < 2; i++) assert.ok((await a.use('list_products')).products)
  assert.match((await a.use('list_products')).error, /Too many calls: the limit is 3 a minute/)
  assert.equal((await limited.upload(await phonePhoto())).status, 429)
  assert.ok((await b.use('list_products')).products, 'the reader has a count of its own')
  await Promise.all([a.close(), b.close()])
  await limited.stop()
})

test('an extension file adds a tool and refuses a product by its own rule', async () => {
  const extended = await startServer({ ...settings, EXTENSION: './examples/extension.mjs' })
  const [client, asReader] = [await extended.client('shopkeeper'), await extended.client('reader')]
  assert.match((await client.use('create_product', newPiece('Made-up fur coat'))).error, /does not sell fur/)
  assert.match((await client.use('change_texts', { id: piece.id, title: 'Made-up fur hat' })).error, /does not sell fur/)
  assert.equal((await client.use('create_product', newPiece('Made-up wool coat'))).status, 'draft')
  assert.deepEqual(await asReader.use('get_product_tags', { id: piece.id }), { tags: [] })
  assert.ok((await asReader.use('get_product_tags', { id: '../orders' })).error)
  assert.ok((await asReader.use('get_product_tags', { id: piece.id, more: 1 })).error)
  await Promise.all([client.close(), asReader.close()])
  await extended.stop()
})

test('stdio works, with the one role of the settings', async () => {
  const stdio = { ...settings, MCP_TRANSPORT: 'http' } // a variable FastMCP reads: it must not open a port
  for (const [role, names] of [['reader', READER_TOOLS], ['shopkeeper', [...READER_TOOLS, ...SHOPKEEPER_TOOLS].sort()], ['owner', [...READER_TOOLS, ...SHOPKEEPER_TOOLS, ...OWNER_TOOLS].sort()]]) {
    const client = await startStdio({ ...stdio, MCP_ROLE: role })
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), names)
    assert.equal((await client.use('get_product', { id: piece.id })).product.id, piece.id)
    assert.equal(!(await client.use('set_stock', { id: piece.id, quantity: 1 })).error, role !== 'reader')
    await client.close()
  }
  await assert.rejects(startStdio(stdio), 'no role')
})

test('wrong settings stop the server at the start', async () => {
  for (const wrong of [{ MEDUSA_URL: 'nowhere' }, { MEDUSA_API_KEY: '' }, { CALLS_PER_MINUTE: 'many' }, { READER_TOKEN: 'short' }, { READER_TOKEN: TOKENS.shopkeeper }, { OWNER_TOKEN: TOKENS.shopkeeper }, { READER_TOKEN: '', SHOPKEEPER_TOKEN: '', OWNER_TOKEN: '' }, { PHOTO_DIR: '/no/such/folder' }]) {
    await assert.rejects(startServer({ ...settings, ...wrong }), JSON.stringify(wrong))
  }
})

test('neither the key nor a token is ever in an answer or a log', async () => {
  const broken = await startServer({ ...settings, MEDUSA_API_KEY: `${shop.key}\n` })
  const wrongKey = await startServer({ ...settings, MEDUSA_API_KEY: 'sk_wrong_made_up_key' })
  const nowhere = await startServer({ ...settings, MEDUSA_URL: 'http://127.0.0.1:1' })
  for (const one of [broken, wrongKey, nowhere]) {
    const client = await one.client('shopkeeper')
    await client.use('list_products')
    await client.use('take_offline', { id: piece.id })
    await client.close()
    await one.stop()
  }
  assert.ok(said.length > 100)
  const everything = said.join('\n')
  for (const secret of [shop.key, btoa(`${shop.key}:`), 'sk_wrong_made_up_key', ...Object.values(TOKENS)]) assert.ok(!everything.includes(secret))
})
