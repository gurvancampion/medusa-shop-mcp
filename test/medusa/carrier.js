// A made-up carrier: it calculates its prices and would make its own labels.
const { AbstractFulfillmentProviderService, ModuleProvider, Modules } = require('@medusajs/framework/utils')

class Carrier extends AbstractFulfillmentProviderService {
  static identifier = 'carrier'
  async getFulfillmentOptions() { return [{ id: 'parcel' }] }
  async validateOption() { return true }
  async validateFulfillmentData(option, data) { return data }
  async canCalculate() { return true }
  async calculatePrice() { return { calculated_amount: 7, is_calculated_price_tax_inclusive: true } }
}

module.exports = ModuleProvider(Modules.FULFILLMENT, { services: [Carrier] })
