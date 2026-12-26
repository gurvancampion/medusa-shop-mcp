const { defineConfig } = require('@medusajs/framework/utils')

module.exports = defineConfig({
  admin: { disable: true },
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
    databaseDriverOptions: { ssl: false },
    http: { jwtSecret: 'made-up-secret', cookieSecret: 'made-up-secret', storeCors: '', adminCors: '', authCors: '' },
  },
  modules: [{
    resolve: '@medusajs/medusa/file',
    options: { providers: [{ resolve: '@medusajs/medusa/file-local', id: 'local', options: { backend_url: `http://localhost:${process.env.PORT}/static` } }] },
  }, {
    resolve: '@medusajs/medusa/fulfillment',
    options: { providers: [{ resolve: '@medusajs/medusa/fulfillment-manual', id: 'manual' }, { resolve: require.resolve('./carrier.js'), id: 'made-up' }] },
  }],
})
