import type {
  KkhayClientConfig,
  CreateInvoiceRequest,
  KkhayInvoice,
  GetInvoiceResponse,
  ListInvoicesQuery,
  ListInvoicesResponse,
  HealthResponse,
} from "./types"

/**
 * Standard API error returned when a K Khay endpoint fails.
 */
export class KkhayApiError extends Error {
  public readonly status: number
  public readonly code?: string
  public readonly details?: unknown
  public readonly retryAfter?: number

  constructor(
    status: number,
    message: string,
    code?: string,
    details?: unknown,
    retryAfter?: number
  ) {
    super(`KkhayApiError [HTTP ${status}]: ${message}`)
    this.name = "KkhayApiError"
    this.status = status
    this.code = code
    this.details = details
    this.retryAfter = retryAfter
    Object.setPrototypeOf(this, KkhayApiError.prototype)
  }
}

/**
 * Official Node.js and TypeScript client for the K Khay Non-Custodial Crypto Payment Gateway.
 *
 * Supports 190+ EVM, UTXO (Bitcoin, Dogecoin, Litecoin), Solana, TON, Tron, and XRPL networks
 * with 500+ cryptocurrencies and direct-to-wallet settlement.
 *
 * @example
 * ```typescript
 * import { KkhayClient } from "kkhay"
 *
 * const kkhay = new KkhayClient({
 *   apiKey: process.env.KKHAY_API_KEY!, // starts with "kkhay_live_"
 * })
 *
 * const { invoice } = await kkhay.createInvoice({
 *   amount: 49.99,
 *   currency: "USD",
 *   payNetwork: "base",
 *   payToken: "USDC",
 *   orderId: "ORDER-101",
 *   title: "Pro Subscription",
 *   redirectUrl: "https://myshop.com/success",
 * })
 *
 * console.log("Hosted Checkout URL:", invoice.hostedUrl)
 * console.log("Deposit Address:", invoice.depositAddress)
 * ```
 */
export class KkhayClient {
  public readonly apiKey: string
  public readonly baseUrl: string
  public readonly timeoutMs: number

  constructor(config: KkhayClientConfig) {
    if (!config || !config.apiKey || typeof config.apiKey !== "string") {
      throw new Error("KkhayClient: A valid 'apiKey' string is required.")
    }
    this.apiKey = config.apiKey.trim()
    this.baseUrl = (config.baseUrl || "https://api.kkhay.com").replace(/\/$/, "")
    this.timeoutMs = config.timeoutMs || 30_000
  }

  /**
   * Resolves endpoint URLs across subdomains, main domains, and local dev proxies.
   */
  private getUrl(path: string): string {
    const cleanPath = path.startsWith("/") ? path : `/${path}`
    if (this.baseUrl.endsWith("/api") || this.baseUrl.includes("api.")) {
      return `${this.baseUrl}${cleanPath}`
    }
    return `${this.baseUrl}/api${cleanPath}`
  }

  /**
   * Internal HTTP request handler with timeout and structured error extraction.
   */
  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const url = this.getUrl(path)
    const headers: Record<string, string> = {
      Accept: "application/json",
      "x-api-key": this.apiKey,
      "User-Agent": "kkhay-node/1.0.5",
      ...(options.headers as Record<string, string>),
    }

    if (options.body && typeof options.body === "string") {
      headers["Content-Type"] = "application/json"
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const response = await fetch(url, {
        ...options,
        headers,
        signal: controller.signal,
      })

      clearTimeout(timer)

      const contentType = response.headers.get("content-type") || ""
      const isJson = contentType.includes("application/json")

      if (!response.ok) {
        let errorMessage = `Request failed with status ${response.status}`
        let errorCode: string | undefined
        let errorDetails: unknown
        let retryAfter: number | undefined

        if (response.status === 429) {
          const headerVal = response.headers?.get?.("retry-after")
          const parsedHeader = headerVal ? Number(headerVal) : NaN
          if (Number.isFinite(parsedHeader) && parsedHeader > 0) {
            retryAfter = parsedHeader
          }
        }

        if (isJson) {
          const errorBody = await response.json().catch(() => null)
          if (errorBody) {
            errorMessage = errorBody.message || errorBody.error || errorMessage
            errorCode = errorBody.code
            errorDetails = errorBody.details
            if (retryAfter === undefined && typeof errorBody.retryAfter === "number" && errorBody.retryAfter > 0) {
              retryAfter = errorBody.retryAfter
            }
          }
        } else {
          const text = await response.text().catch(() => "")
          if (text) errorMessage = text
        }

        throw new KkhayApiError(response.status, errorMessage, errorCode, errorDetails, retryAfter)
      }

      if (!isJson) {
        return {} as T
      }

      return (await response.json()) as T
    } catch (err) {
      clearTimeout(timer)
      if (err instanceof KkhayApiError) {
        throw err
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw new KkhayApiError(408, `Request timed out after ${this.timeoutMs}ms`)
      }
      throw new KkhayApiError(500, err instanceof Error ? err.message : "Network error")
    }
  }

  /**
   * Create a new non-custodial crypto payment invoice.
   *
   * @param params Invoice configuration parameters
   * @returns Object containing the created invoice and customer hostedUrl
   */
  async createInvoice(params: CreateInvoiceRequest): Promise<{ ok: boolean; invoice: KkhayInvoice }> {
    const resolvedAmount = params.amount ?? params.priceAmount
    if (resolvedAmount === undefined || resolvedAmount <= 0) {
      throw new Error("createInvoice: 'amount' or 'priceAmount' must be a positive number.")
    }

    const payload = {
      ...params,
      amount: resolvedAmount,
      priceAmount: resolvedAmount,
      currency: params.currency || params.priceCurrency || "USD",
      priceCurrency: params.priceCurrency || params.currency || "USD",
    }

    return this.request<{ ok: boolean; invoice: KkhayInvoice }>("/v1/gateway/invoices", {
      method: "POST",
      body: JSON.stringify(payload),
    })
  }

  /**
   * Retrieve the status, blockchain transactions, and details of a specific invoice by ID.
   *
   * @param invoiceId The unique invoice UUID
   */
  async getInvoice(invoiceId: string): Promise<GetInvoiceResponse> {
    if (!invoiceId || typeof invoiceId !== "string") {
      throw new Error("getInvoice: 'invoiceId' is required.")
    }

    return this.request<GetInvoiceResponse>(
      `/v1/gateway/invoices/${encodeURIComponent(invoiceId.trim())}`,
      { method: "GET" }
    )
  }

  /**
   * List and filter invoices generated by your gateway account.
   *
   * @param query Pagination, status, type, and search filters
   */
  async listInvoices(query: ListInvoicesQuery = {}): Promise<ListInvoicesResponse> {
    const params = new URLSearchParams()
    if (query.page) params.set("page", String(query.page))
    if (query.limit) params.set("limit", String(query.limit))
    if (query.status) params.set("status", query.status)
    if (query.type) params.set("type", query.type)
    if (query.search) params.set("search", query.search)

    const queryStr = params.toString() ? `?${params.toString()}` : ""
    return this.request<ListInvoicesResponse>(`/v1/gateway/invoices${queryStr}`, {
      method: "GET",
    })
  }

  /**
   * Check connectivity and health of the K Khay Gateway API.
   */
  async checkHealth(): Promise<HealthResponse> {
    return this.request<HealthResponse>("/health", { method: "GET" })
  }
}
