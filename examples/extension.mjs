// An example of a shop's own file. Start the server with EXTENSION=./examples/extension.mjs
export default function ({ tool, rule, api, id }) {
  // A rule sees the fields of a call before the tool runs, and throws to refuse it.
  // It covers one tool, so name each tool that could go around it.
  for (const name of ['create_product', 'change_texts']) {
    rule(name, ({ title }) => {
      if (/\bfur\b/i.test(title)) throw new Error('This shop does not sell fur')
    })
  }

  // A tool of the shop. `api` calls Medusa's Admin API: the address is a list, and `id` checks an ID.
  tool({
    name: 'get_product_tags',
    description: 'The tags of a product.',
    roles: ['reader', 'shopkeeper'],
    readOnly: true,
    input: { id: id('The product: prod_…') },
  }, async ({ id }) => {
    const { product } = await api('GET', ['products', id], { query: { fields: 'tags.value' } })
    return { tags: product.tags.map(tag => tag.value) }
  })
}
