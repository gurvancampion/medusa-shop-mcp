// medusa exec ./create-key.js: prints a new admin key.
module.exports.default = async ({ container }) => {
  const [key] = await container.resolve('api_key').createApiKeys([{ title: 'Test', type: 'secret', created_by: 'test' }])
  console.log(`KEY=${key.token}`)
}
