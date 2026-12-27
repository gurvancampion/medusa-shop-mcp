# medusa-shop-mcp

Manage a self-hosted [Medusa](https://medusajs.com) v2 shop from a chat: list products from photos, change prices and stock, publish, and handle orders and discounts. It is an [MCP](https://modelcontextprotocol.io) server, tested on Medusa 2.25.2.

Its purpose is Medusa's own Admin API as chat tools, for any Medusa v2 shop, and nothing more. What belongs to one shop, a carrier or a payment provider goes in [your own file](#your-own-tools-and-rules).

Not on npm yet: run it from a clone.

## Tools

| Tool | What it does | Who |
|---|---|---|
| `list_products`, `get_product` | Search and read products. `get_product` also gives the prices, stock, weight and size | everyone |
| `list_orders`, `get_order` | Read orders. For the owner only, `get_order` also gives the buyer's name, email, phone and delivery address, and the payments | everyone |
| `create_product` | Create a product from photos, always as a draft. Its weight, length, width and height are optional | shopkeeper, owner |
| `change_texts` | Change the title, subtitle or description | shopkeeper, owner |
| `change_price` | Change one price. Other currencies, regional prices, quantity prices and sales stay | shopkeeper, owner |
| `set_stock` | Set how many are in stock | shopkeeper, owner |
| `change_measures` | Set or correct the weight, length, width and height of a variant, for the parcel (see [below](#weight-and-size)) | shopkeeper, owner |
| `publish_product` | Put a draft on sale, after asking a person (see [below](#some-tools-ask-a-person-if-the-chat-client-does)) | shopkeeper, owner |
| `take_offline` | Make a product a draft again | shopkeeper, owner |
| `cancel_order` | Cancel an order that was not sent. Medusa also refunds what was paid | owner |
| `refund_payment` | Refund all or part of a payment | owner |
| `list_discounts`, `create_discount`, `stop_discount` | Discounts with a code or automatic, a percentage or an amount, on everything or on some products, with dates and a limit of uses | owner |
| `list_collections`, `create_collection`, `change_collection_products` | Collections, and the products in them | owner |
| `list_categories`, `create_category`, `change_category_products` | Categories, and the products in them | owner |
| `change_photos` | Add, remove and order the photos of a product | owner |

It cannot delete a product, or see the list of customers and the settings. Sending orders and delivery prices are left to Medusa's admin: they depend on how each shop ships. A photo removed from a product stays in the shop's file storage. Kits are not supported: when a variant is made of several pieces, set its stock in Medusa.

Each generated tool takes only some of the fields that Medusa takes. To add one, add its name to `only` in the list of operations in `src/medusa.mjs`, then run `node scripts/openapi.mjs 2.25.2` after `pnpm install`. Its type and description come from Medusa's OpenAPI file.

## Connect your shop

You need Node 22.22 or later, [pnpm](https://pnpm.io/installation), and a Medusa v2 shop with at least one stock location.

**1. Install**

```sh
git clone https://github.com/gurvancampion/medusa-shop-mcp.git
cd medusa-shop-mcp
pnpm install --prod
mkdir photos
cp .env.example .env
```

**2. Make a key.** In Medusa Admin, open **Settings**, then **Secret API Keys**, and create one. This key can do everything in the shop. It stays in this server.

**3. Fill in `.env`.** Set `MEDUSA_URL`, `MEDUSA_API_KEY` and `SHOPKEEPER_TOKEN`. Make the token with `openssl rand -hex 32`. Set `READER_TOKEN` too if someone should only read, and `OWNER_TOKEN` for the person who handles refunds and discounts.

**4. Start**

```sh
pnpm start
```

It says `Ready on http://127.0.0.1:4000/mcp`.

**5. Connect the chat.** In Claude Code, with your token:

```sh
claude mcp add --transport http shop http://127.0.0.1:4000/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

Any other MCP client works the same way: the address, and an `Authorization` header.

**6. Try it.** Put a photo in the `photos` folder and ask:

> Create a product from hat.jpg: "Red hat", 45 euros, 2 in stock.

### Without HTTP

A chat client on the same computer can also start the server itself, over stdio. Leave `MCP_PORT` empty in `.env` and set `MCP_ROLE` to `reader`, `shopkeeper` or `owner`. Then, from this folder:

```sh
claude mcp add shop -- node --env-file="$PWD/.env" "$PWD/src/cli.mjs"
```

Write the whole path in `PHOTO_DIR` and `EXTENSION`: the client chooses the folder the server starts in.

### On another computer

Set `MCP_HOST=0.0.0.0` and put a proxy with HTTPS in front: without HTTPS, the token can be read on the way. Never open the port to the internet directly.

Photos then come through `/photos`, with the shopkeeper's or the owner's token:

```sh
curl https://mcp.your-shop.example/photos -H "Authorization: Bearer YOUR_TOKEN" --data-binary @hat.jpg
```

It answers `{"photo":"3f0c….jpeg"}`: use that name in `create_product`.

## Some tools ask a person, if the chat client does

`publish_product`, `cancel_order`, `refund_payment`, `create_discount` and `stop_discount` carry the mark `anthropic/requiresUserInteraction`. **The question depends on the chat client.** Claude Code reads the mark and asks a person each time. Another client may ignore it and publish or refund without asking, and so can any program that has the shopkeeper's or the owner's token. This server cannot know whether a person was asked.

If that matters, give that client the reader's token.

**What the question shows for `publish_product`:** the title and the base price in the shop's currency, or the lowest one when the product has several variants. The server refuses if they are not what the shop holds. The question does not show the texts, photos, stock, other currencies, regional prices or sales.

**For the owner's tools,** it shows the fields sent to Medusa, such as the ID of a payment and the amount. The assistant is told to say first, in plain words, which order or discount it is. This server does not check what it says.

**When the answer to a change is lost or cannot be read,** a refund for example, the server does not send it again. It says that it may have been done.

**What asks no question:** `change_texts`, `change_price`, `set_stock`, `change_measures`, `take_offline`, `change_photos` and the changes to collections and categories also work on a product that is already on sale, and the shop's customers see the change at once.

## Weight and size

Medusa stores a weight, length, width and height for each variant as plain numbers, and defines no unit. They are in your shop's own units, and your carrier's plugin decides which. This server converts nothing: tell the assistant your units.

## Settings

| Setting | Default | |
|---|---|---|
| `MEDUSA_URL`, `MEDUSA_API_KEY` | needed | The shop and its secret key |
| `MCP_PORT` | | HTTP on this port. Without it, stdio |
| `MCP_HOST` | `127.0.0.1` | The address HTTP listens on |
| `READER_TOKEN`, `SHOPKEEPER_TOKEN`, `OWNER_TOKEN` | | One token per role, 16 characters or more. HTTP needs at least one |
| `MCP_ROLE` | | The role over stdio: `reader`, `shopkeeper` or `owner` |
| `ALLOWED_ORIGINS` | | Web pages send their origin, and all are refused. List exceptions with commas, such as `https://chat.example`. This is a check only: the server sends no CORS headers |
| `CALLS_PER_MINUTE` | `60` | Tool calls and uploads, for each token. Other requests, such as listing the tools, are not counted |
| `CURRENCY` | the only one | Such as `eur` |
| `STOCK_LOCATION_ID`, `SALES_CHANNEL_ID`, `SHIPPING_PROFILE_ID` | the only one | When the shop has several, the server asks for the setting and names the choices |
| `PHOTO_DIR` | | The only folder photos are read from. Uploads are saved there, and stay until you delete them |
| `MAX_PHOTO_MB` | `10` | The limit for one photo, before and after cleaning. A photo may also have 50 million pixels at most |
| `EXTENSION` | | Your own file, below |

## Your own tools and rules

Put them in a file of your own and set `EXTENSION=./my-shop.mjs`. [examples/extension.mjs](examples/extension.mjs) refuses a product by its title and adds a tool. The file exports a function, which gets:

- `rule(tool, check)`: `check` sees the fields of a call first, and throws to refuse it.
- `tool({ name, description, roles, readOnly, ask, input }, run)`: adds a tool. `input` is an object of [Zod](https://zod.dev) fields; any other field is refused. `ask: true` adds the mark above.
- `api(method, path, { query, body })`: calls Medusa's Admin API, with the address as a list: `api('GET', ['products', id])`.
- `id(description)`: a field for an ID, checked. `z`: Zod.

This file runs with all the rights of the server: only use one you trust.

## Photos

JPEG, PNG and WebP, recognised by their content. Each one is turned upright and written again with its colour profile but without place, camera or other data. JPEG and WebP lose a little quality, too little to see.

[sharp](https://sharp.pixelplumbing.com) does this work. It adds about 20 MB to the install on Linux, most of it the image library libvips.

## Development

`src/general.mjs` makes tools from any OpenAPI file and knows nothing about Medusa. `src/medusa.mjs` holds the list of operations and the written tools. [The first decision](docs/adr/0001-medusa-admin-api-as-chat-tools.md) says what belongs here, and why.

The tests run on a real, empty Medusa and need an empty Postgres database:

```sh
docker run -d --rm --name test-shop -p 127.0.0.1:5433:5432 -e POSTGRES_PASSWORD=made-up postgres:17-alpine
pnpm install
pnpm --dir test/medusa install
DATABASE_URL=postgres://postgres:made-up@127.0.0.1:5433/postgres pnpm test
docker stop test-shop
```

`node scripts/openapi.mjs 2.25.2` writes `src/medusa-openapi.json` again, for another version of Medusa.

## Licence

MIT. `src/medusa-openapi.json` is an excerpt of Medusa's own API file, with the few fields that file forgets, also MIT: see [its notice](src/medusa-openapi.LICENSE.txt).
