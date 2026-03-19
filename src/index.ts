import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  CinetPayClient,
  PAYMENT_METHODS_BY_COUNTRY,
  COUNTRY_CODES,
  CURRENCIES,
  CHANNELS,
  isFinalStatus,
  type PaymentRequest,
  type TransferRequest,
} from 'cinetpay-js'

// ── Parse credentials from environment variables ──

function parseCredentials(): Record<string, { apiKey: string; apiPassword: string }> {
  const credentials: Record<string, { apiKey: string; apiPassword: string }> = {}

  for (const country of COUNTRY_CODES) {
    const apiKey = process.env[`CINETPAY_API_KEY_${country}`]
    const apiPassword = process.env[`CINETPAY_API_PASSWORD_${country}`]
    if (apiKey && apiPassword) {
      credentials[country] = { apiKey, apiPassword }
    }
  }

  // Also check generic keys (single country usage)
  if (Object.keys(credentials).length === 0) {
    const apiKey = process.env.CINETPAY_API_KEY
    const apiPassword = process.env.CINETPAY_API_PASSWORD
    const country = process.env.CINETPAY_COUNTRY ?? 'CI'
    if (apiKey && apiPassword) {
      credentials[country.toUpperCase()] = { apiKey, apiPassword }
    }
  }

  return credentials
}

// ── Initialize CinetPay client ──

const credentials = parseCredentials()

if (Object.keys(credentials).length === 0) {
  console.error(
    'No CinetPay credentials found. Set environment variables:\n' +
    '  CINETPAY_API_KEY_CI / CINETPAY_API_PASSWORD_CI (per country)\n' +
    '  or CINETPAY_API_KEY / CINETPAY_API_PASSWORD (single country)',
  )
  process.exit(1)
}

const client = new CinetPayClient({
  credentials,
  forceIPv4: process.env.CINETPAY_FORCE_IPV4 === 'true',
  baseUrl: process.env.CINETPAY_BASE_URL,
})

const configuredCountries = client.countries()

// ── MCP Server ──

const server = new McpServer({
  name: 'cinetpay',
  version: '0.1.0',
})

// ── Tool: get_balance ──

server.tool(
  'get_balance',
  'Get the available balance of a CinetPay merchant account for a specific country',
  {
    country: z.enum(configuredCountries as [string, ...string[]])
      .describe('Country code (e.g. CI, SN, CM)'),
  },
  async ({ country }) => {
    try {
      const balance = await client.balance.get(country)
      return {
        content: [{
          type: 'text' as const,
          text: `Balance for ${country}: ${balance.availableBalance} ${balance.currency}`,
        }],
      }
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      }
    }
  },
)

// ── Tool: check_payment_status ──

server.tool(
  'check_payment_status',
  'Check the status of a CinetPay payment by transaction ID or merchant transaction ID',
  {
    identifier: z.string()
      .describe('Payment token, CinetPay transaction ID, or merchant transaction ID'),
    country: z.enum(configuredCountries as [string, ...string[]])
      .describe('Country code (e.g. CI, SN)'),
  },
  async ({ identifier, country }) => {
    try {
      const status = await client.payment.getStatus(identifier, country)
      const final = isFinalStatus(status.status) ? ' (FINAL)' : ' (in progress)'
      return {
        content: [{
          type: 'text' as const,
          text: [
            `Payment Status: ${status.status}${final}`,
            `Transaction ID: ${status.transactionId}`,
            `Merchant Transaction ID: ${status.merchantTransactionId}`,
            status.user.name ? `Customer: ${status.user.name} (${status.user.email}, ${status.user.phoneNumber})` : null,
          ].filter(Boolean).join('\n'),
        }],
      }
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      }
    }
  },
)

// ── Tool: initialize_payment ──

server.tool(
  'initialize_payment',
  'Initialize a new CinetPay web payment. Returns a payment URL to redirect the customer to.',
  {
    country: z.enum(configuredCountries as [string, ...string[]])
      .describe('Country code (e.g. CI, SN)'),
    amount: z.number().int().min(100).max(2_500_000)
      .describe('Payment amount in the smallest currency unit (integer, e.g. 1000 = 1000 XOF)'),
    currency: z.enum(Object.values(CURRENCIES) as [string, ...string[]])
      .describe('Currency code: XOF, XAF, GNF, CDF, or USD'),
    merchant_transaction_id: z.string().max(30)
      .describe('Unique transaction ID from your system (max 30 chars)'),
    designation: z.string().max(255)
      .describe('Payment description shown to the customer'),
    client_email: z.string().email()
      .describe('Customer email address'),
    client_first_name: z.string().min(2).max(255)
      .describe('Customer first name'),
    client_last_name: z.string().min(2).max(255)
      .describe('Customer last name'),
    notify_url: z.string().url()
      .describe('Webhook URL for payment status notifications'),
    success_url: z.string().url()
      .describe('Redirect URL after successful payment'),
    failed_url: z.string().url()
      .describe('Redirect URL after failed payment'),
    channel: z.enum(Object.values(CHANNELS) as [string, ...string[]]).optional()
      .describe('Payment channel: PUSH, OTP, or QRCODE (default: PUSH)'),
  },
  async (params) => {
    try {
      const request: PaymentRequest = {
        currency: params.currency as PaymentRequest['currency'],
        merchantTransactionId: params.merchant_transaction_id,
        amount: params.amount,
        lang: 'fr',
        designation: params.designation,
        clientEmail: params.client_email,
        clientFirstName: params.client_first_name,
        clientLastName: params.client_last_name,
        successUrl: params.success_url,
        failedUrl: params.failed_url,
        notifyUrl: params.notify_url,
        channel: (params.channel ?? 'PUSH') as PaymentRequest['channel'],
      }

      const payment = await client.payment.initialize(request, params.country)

      return {
        content: [{
          type: 'text' as const,
          text: [
            `Payment initialized successfully!`,
            ``,
            `Payment URL: ${payment.paymentUrl}`,
            `Payment Token: ${payment.paymentToken}`,
            `Transaction ID: ${payment.transactionId}`,
            `Notify Token: ${payment.notifyToken}`,
            `Must redirect: ${payment.details.mustBeRedirected}`,
            `Status: ${payment.details.status}`,
          ].join('\n'),
        }],
      }
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      }
    }
  },
)

// ── Tool: create_transfer ──

server.tool(
  'create_transfer',
  'Send money to a mobile money phone number via CinetPay',
  {
    country: z.enum(configuredCountries as [string, ...string[]])
      .describe('Country code (e.g. CI, SN)'),
    amount: z.number().int().min(100).max(1_500_000)
      .describe('Transfer amount (integer)'),
    currency: z.enum(Object.values(CURRENCIES) as [string, ...string[]])
      .describe('Currency code: XOF, XAF, GNF, CDF, or USD'),
    phone_number: z.string()
      .describe('Recipient phone number in international format (e.g. +2250707000001)'),
    payment_method: z.string()
      .describe('Mobile money operator (e.g. OM_CI, WAVE_SN, MTN_CM)'),
    merchant_transaction_id: z.string().max(30)
      .describe('Unique transaction ID from your system'),
    reason: z.string().max(255)
      .describe('Reason for the transfer'),
    notify_url: z.string().url()
      .describe('Webhook URL for transfer status notifications'),
  },
  async (params) => {
    try {
      const request: TransferRequest = {
        currency: params.currency as TransferRequest['currency'],
        merchantTransactionId: params.merchant_transaction_id,
        phoneNumber: params.phone_number,
        amount: params.amount,
        paymentMethod: params.payment_method as TransferRequest['paymentMethod'],
        reason: params.reason,
        notifyUrl: params.notify_url,
      }

      const transfer = await client.transfer.create(request, params.country)

      return {
        content: [{
          type: 'text' as const,
          text: [
            `Transfer initiated!`,
            ``,
            `Status: ${transfer.status}`,
            `Transaction ID: ${transfer.transactionId}`,
            `Amount: ${transfer.amount} ${transfer.currency}`,
            `Fees: ${transfer.feeAmount} ${transfer.currency}`,
            `Phone: ${transfer.phoneNumber}`,
          ].join('\n'),
        }],
      }
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      }
    }
  },
)

// ── Tool: check_transfer_status ──

server.tool(
  'check_transfer_status',
  'Check the status of a CinetPay money transfer',
  {
    transaction_id: z.string()
      .describe('CinetPay transaction ID of the transfer'),
    country: z.enum(configuredCountries as [string, ...string[]])
      .describe('Country code (e.g. CI, SN)'),
  },
  async ({ transaction_id, country }) => {
    try {
      const status = await client.transfer.getStatus(transaction_id, country)
      const final = isFinalStatus(status.status) ? ' (FINAL)' : ' (in progress)'
      return {
        content: [{
          type: 'text' as const,
          text: [
            `Transfer Status: ${status.status}${final}`,
            `Transaction ID: ${status.transactionId}`,
            `Amount: ${status.amount}`,
            `Fees: ${status.feeAmount}`,
            status.user ? `Recipient: ${status.user.name}` : null,
          ].filter(Boolean).join('\n'),
        }],
      }
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      }
    }
  },
)

// ── Tool: list_payment_methods ──

server.tool(
  'list_payment_methods',
  'List available mobile money payment methods (operators) for a given country',
  {
    country: z.enum([...COUNTRY_CODES] as [string, ...string[]])
      .describe('Country code (e.g. CI, SN, CM, BJ)'),
  },
  async ({ country }) => {
    const methods = PAYMENT_METHODS_BY_COUNTRY[country as keyof typeof PAYMENT_METHODS_BY_COUNTRY]
    if (!methods) {
      return {
        content: [{
          type: 'text' as const,
          text: `No payment methods found for country "${country}". Available countries: ${COUNTRY_CODES.join(', ')}`,
        }],
      }
    }
    return {
      content: [{
        type: 'text' as const,
        text: `Payment methods for ${country}:\n${methods.map((m) => `  - ${m}`).join('\n')}`,
      }],
    }
  },
)

// ── Tool: list_configured_countries ──

server.tool(
  'list_configured_countries',
  'List countries configured with API credentials in this MCP server',
  {},
  async () => {
    return {
      content: [{
        type: 'text' as const,
        text: `Configured countries: ${configuredCountries.join(', ')}\n\nAll supported countries: ${COUNTRY_CODES.join(', ')}`,
      }],
    }
  },
)

// ── Start server ──

async function main() {
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

main().catch((error) => {
  console.error('Failed to start CinetPay MCP server:', error)
  process.exit(1)
})
