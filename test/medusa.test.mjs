// Every tool and rule, on a real Medusa.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import sharp from 'sharp'
import { said, startServer, startStdio, stopAll, TOKENS } from './server.mjs'
import { startShop } from './shop.mjs'

const MADE_UP_BUYER = { email: 'made-up.buyer@example.com', address: { first_name: 'Madeup', last_name: 'Buyername', address_1: '1 Invented Street', city: 'Inventedtown', postal_code: '00000', country_code: 'fr', phone: '+33000000000' } }
const SHOPKEEPER_TOOLS = ['change_price', 'change_texts', 'create_product', 'publish_product', 'set_stock', 'take_offline']
const READER_TOOLS = ['get_order', 'get_product', 'list_orders', 'list_products']

let shop, server, folder, settings, reader, shopkeeper, piece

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
})
after(async () => {
  await Promise.all([reader?.close(), shopkeeper?.close()])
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
  for (const [role, names] of [['reader', READER_TOOLS], ['shopkeeper', [...READER_TOOLS, ...SHOPKEEPER_TOOLS].sort()]]) {
    const client = await startStdio({ ...stdio, MCP_ROLE: role })
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), names)
    assert.equal((await client.use('get_product', { id: piece.id })).product.id, piece.id)
    assert.equal(!(await client.use('set_stock', { id: piece.id, quantity: 1 })).error, role === 'shopkeeper')
    await client.close()
  }
  await assert.rejects(startStdio(stdio), 'no role')
})

test('wrong settings stop the server at the start', async () => {
  for (const wrong of [{ MEDUSA_URL: 'nowhere' }, { MEDUSA_API_KEY: '' }, { CALLS_PER_MINUTE: 'many' }, { READER_TOKEN: 'short' }, { READER_TOKEN: TOKENS.shopkeeper }, { READER_TOKEN: '', SHOPKEEPER_TOKEN: '' }, { PHOTO_DIR: '/no/such/folder' }]) {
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
