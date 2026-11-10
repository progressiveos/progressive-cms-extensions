// T-Bank (ex-Tinkoff) EACQ adapter.
// API: https://developer.tbank.ru/eacq — Token = sha256 of the values sorted
// by PARAMETER NAME with the terminal Password sorted in as well (it is one
// more parameter, not a suffix); amounts are minor units (kopecks); EACQ works
// in RUB only.
// Notifications are verified synchronously with the same algorithm and expect
// the bank's plain "OK" acknowledgement.
import { createHash, timingSafeEqual } from "node:crypto";
import { PaymentError } from "@pcms/payments";
import type {
  InboundRequestView,
  NormalizedProviderOutcome,
  ParsedCallback,
  PaymentProvider,
  PaymentProviderCapabilities,
  PaymentSecrets,
  ProviderCreateInput,
  ProviderCreateResult,
  ProviderRefundResult,
} from "@pcms/payments";

const DEFAULT_API_BASE = "https://securepay.tbank.ru/v2";
/** EACQ settles in roubles; there is no conversion in this adapter. */
const SUPPORTED_CURRENCY = "RUB";

/** Documented "payment not found" from GetState — the only case that is not an
 * error but an answer "the bank does not know this payment". */
const ERROR_PAYMENT_NOT_FOUND = "6";

function statusOf(providerStatus: string): NormalizedProviderOutcome {
  if (providerStatus === "CONFIRMED") return "SUCCEEDED";
  if (
    providerStatus === "REJECTED" ||
    providerStatus === "CANCELED" ||
    providerStatus === "DEADLINE_EXPIRED" ||
    providerStatus === "REVERSED"
  )
    return "FAILED";
  return "PENDING"; // NEW / AUTHORIZED / FORMSHOWED
}

/**
 * Refund/cancel outcome. REFUNDING/REVERSING are documented NON-FINAL states
 * (e.g. asynchronous SberPay), so they never count as returned money.
 */
function refundStatusOf(providerStatus: string): NormalizedProviderOutcome {
  // F2: a partial refund is CONFIRMED money back — PARTIAL_REFUNDED is the
  // normal EACQ answer for it, not a non-final state.
  if (
    providerStatus === "REFUNDED" ||
    providerStatus === "PARTIAL_REFUNDED" ||
    providerStatus === "REVERSED"
  )
    return "SUCCEEDED";
  if (
    providerStatus === "REJECTED" ||
    providerStatus === "CANCELED" ||
    providerStatus === "AUTH_FAIL" ||
    providerStatus === "DEADLINE_EXPIRED"
  )
    return "FAILED";
  // REFUNDING / REVERSING / anything undocumented: not final.
  return "PENDING";
}

/**
 * T-Bank request token. Review T1: Password is ONE MORE PARAMETER and takes
 * part in the sorting; only the Token itself and nested objects/arrays are
 * excluded. The bank's own example (Amount=19200, OrderId=00000,
 * TerminalKey=MerchantTerminalKey, Password=1…1, Description=…) hashes to
 * 72dd466f8ace0a37a1f740ce5fb78101712bc0665d91a8108c7c8a0ccd426db2.
 */
function requestToken(values: Readonly<Record<string, unknown>>, password: string): string {
  const params: Record<string, unknown> = { ...values, Password: password };
  const parts: string[] = [];
  for (const key of Object.keys(params).sort()) {
    if (key === "Token") continue;
    const value = params[key];
    // Nested structures (DATA, Receipt, any object/array) never enter the hash.
    if (typeof value === "object" && value !== null) continue;
    if (value === undefined || value === null) continue;
    parts.push(typeof value === "string" ? value : String(value));
  }
  return createHash("sha256").update(parts.join(""), "utf8").digest("hex");
}

interface TBankResponse {
  [key: string]: unknown;
  Success?: boolean;
  ErrorCode?: string;
  Message?: string;
  Details?: string;
  PaymentId?: string | number;
  Status?: string;
  PaymentURL?: string;
}

function isNotFound(body: TBankResponse): boolean {
  return String(body.ErrorCode ?? "") === ERROR_PAYMENT_NOT_FOUND;
}

export class TBankProvider implements PaymentProvider {
  readonly providerType = "tbank";
  readonly secretRequirements = ["terminalKey", "password"] as const;
  /** The terminal key identifies the merchant terminal; the password rotates. */
  readonly merchantIdentitySlots = ["terminalKey"] as const;
  readonly trustedEndpointOrigins = ["https://securepay.tbank.ru"] as const;
  /** Where historical (pre-policy) calls actually went: the built-in default. */
  readonly defaultEndpointOrigins = ["https://securepay.tbank.ru"] as const;
  /** EACQ expects the plain body OK; a JSON acknowledgement is retried. */
  readonly callbackAck = "OK";
  readonly configSchema: Record<string, unknown> = {
    type: "object",
    additionalProperties: false,
    properties: {
      apiBase: { type: "string", description: "default https://securepay.tbank.ru/v2" },
    },
  };

  private readonly config: { apiBase?: string };

  constructor(config: { apiBase?: string } = {}) {
    this.config = config;
  }

  /** CORE-PAYMENTS-ADMIN-CONFIG-01: a fresh adapter per call carrying THIS
   * connection's saved settings. */
  withConfig(config: Readonly<Record<string, unknown>>): TBankProvider {
    const apiBase = typeof config["apiBase"] === "string" ? config["apiBase"] : undefined;
    return new TBankProvider(apiBase === undefined ? {} : { apiBase });
  }

  capabilities(): PaymentProviderCapabilities {
    return { cancel: true, refund: true, providerIdempotency: true, statusSync: true };
  }

  private async call(
    secrets: PaymentSecrets,
    method: "Init" | "GetState" | "Cancel",
    fields: Record<string, unknown>,
  ): Promise<TBankResponse> {
    const base = this.config.apiBase ?? DEFAULT_API_BASE;
    const terminalKey = secrets.values["terminalKey"] ?? "";
    const password = secrets.values["password"] ?? "";
    const payload = {
      TerminalKey: terminalKey,
      ...fields,
      Token: requestToken({ ...fields, TerminalKey: terminalKey }, password),
    };
    const response = await fetch(`${base}/${method}`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    // T6: 5xx / 429 / transport do not prove anything about the operation —
    // they are unknown outcomes, not a validation refusal.
    if (response.status >= 500 || response.status === 429) {
      throw new PaymentError(
        "PAYMENT_PROVIDER_UNAVAILABLE",
        `tbank ${method} → HTTP ${response.status} (outcome unknown; reconcile before retrying)`,
      );
    }
    let body: TBankResponse;
    try {
      body = (await response.json()) as TBankResponse;
    } catch {
      // T8: a money request answered with unparsable content has an UNKNOWN
      // outcome; it is never treated as success or as a refusal.
      throw new PaymentError(
        "PAYMENT_PROVIDER_UNAVAILABLE",
        `tbank ${method} returned a body that is not JSON (HTTP ${response.status}); outcome unknown`,
      );
    }
    if (body.Success === false) {
      const detail = String(body.Message ?? body.Details ?? body.ErrorCode ?? "unknown error");
      const code = isNotFound(body) ? "PAYMENT_NOT_FOUND" : "PAYMENT_REQUEST_INVALID";
      throw new PaymentError(code, `tbank ${method} refused: ${detail}`, {
        details: { error_code: body.ErrorCode ?? null, http_status: response.status },
      });
    }
    // F3: only a literal boolean true confirms the operation. A missing or
    // non-boolean Success (e.g. the string "false") is NOT a verdict.
    if (body.Success !== true) {
      throw new PaymentError(
        "PAYMENT_PROVIDER_UNAVAILABLE",
        `tbank ${method} answered without a boolean Success (got ${JSON.stringify(body.Success) ?? "nothing"}); outcome unknown`,
      );
    }
    if (!response.ok) {
      throw new PaymentError(
        "PAYMENT_PROVIDER_UNAVAILABLE",
        `tbank ${method} → HTTP ${response.status} without a bank verdict`,
      );
    }
    return body;
  }

  /** T8: a successful HTTP answer must still carry the fields the method owes. */
  /**
   * F3: a successful HTTP answer must carry the method's fields with the right
   * SHAPE. String(undefined) === "undefined" and an object would both have
   * passed the old check.
   */
  private requireFields(
    method: string,
    body: TBankResponse,
    fields: readonly (readonly [string, "string" | "identifier" | "status"])[],
  ): void {
    const problems: string[] = [];
    for (const [field, kind] of fields) {
      const value = body[field];
      if (kind === "identifier") {
        const ok =
          (typeof value === "string" && value !== "") ||
          (typeof value === "number" && Number.isFinite(value));
        if (!ok) problems.push(`${field} (identifier)`);
      } else if (typeof value !== "string" || value === "") {
        problems.push(`${field} (string)`);
      }
    }
    if (problems.length > 0) {
      throw new PaymentError(
        "PAYMENT_PROVIDER_UNAVAILABLE",
        `tbank ${method} answered without a valid ${problems.join(", ")}; outcome unknown`,
      );
    }
  }

  /** F3: an answer about ANOTHER payment is not an answer about this one. */
  private requireSamePayment(method: string, body: TBankResponse, expected: string): void {
    const returned = body["PaymentId"];
    if (returned === undefined || returned === null) return;
    const matches =
      (typeof returned === "string" || typeof returned === "number") &&
      String(returned) === String(expected);
    if (!matches) {
      throw new PaymentError(
        "PAYMENT_PROVIDER_UNAVAILABLE",
        `tbank ${method} answered about a different payment; outcome unknown`,
      );
    }
  }

  private requireRub(operation: string, currency: string): void {
    // T4: EACQ settles in RUB; converting silently would mismatch the books.
    if (currency !== SUPPORTED_CURRENCY) {
      throw new PaymentError(
        "PAYMENT_CURRENCY_UNSUPPORTED",
        `tbank ${operation} supports ${SUPPORTED_CURRENCY} only, got ${currency}; no request was sent`,
      );
    }
  }

  async createPayment(
    input: ProviderCreateInput,
    secrets: PaymentSecrets,
  ): Promise<ProviderCreateResult> {
    this.requireRub("create", input.currency);
    const result = await this.call(secrets, "Init", {
      Amount: Math.round(input.amount * 100),
      OrderId: input.paymentId,
      ...(input.description === undefined ? {} : { Description: input.description.slice(0, 140) }),
      ...(input.callbackUrl === undefined ? {} : { NotificationURL: input.callbackUrl }),
      DATA: { pcmsIdempotencyKey: input.idempotencyKey },
    });
    this.requireFields("Init", result, [
      ["PaymentId", "identifier"],
      ["Status", "status"],
    ]);
    const paymentId = String(result["PaymentId"]);
    const status = String(result["Status"]);
    return {
      externalId: paymentId,
      status: statusOf(status),
      providerStatus: status,
      // T3: the bank's payment form has to reach the storefront.
      ...(typeof result.PaymentURL === "string" && result.PaymentURL !== ""
        ? { paymentUrl: result.PaymentURL }
        : {}),
    };
  }

  async getPayment(
    externalId: string,
    secrets: PaymentSecrets,
  ): Promise<{ status: NormalizedProviderOutcome; providerStatus?: string } | null> {
    try {
      const result = await this.call(secrets, "GetState", { PaymentId: externalId });
      this.requireFields("GetState", result, [["Status", "status"]]);
      const status = String(result["Status"]);
      return { status: statusOf(status), providerStatus: status };
    } catch (error) {
      // Only the bank saying "unknown payment" is an answer. A transport or
      // invalid-response failure is an ERROR, not "the payment is gone" (T8).
      if ((error as { code?: string }).code === "PAYMENT_NOT_FOUND") return null;
      throw error;
    }
  }

  async cancelPayment(externalId: string, secrets: PaymentSecrets): Promise<void> {
    const result = await this.call(secrets, "Cancel", { PaymentId: externalId });
    this.requireFields("Cancel", result, [["Status", "status"]]);
    this.requireSamePayment("Cancel", result, externalId);
    const status = String(result["Status"]);
    // F3: the domain marks the payment CANCELLED after this returns, so the
    // bank must have actually cancelled it. An asynchronous/undefined answer is
    // not a cancellation.
    if (status !== "REVERSED" && status !== "CANCELED" && status !== "CANCELLED") {
      throw new PaymentError(
        "PAYMENT_PROVIDER_UNAVAILABLE",
        `tbank Cancel answered Status=${status}; the cancellation is not confirmed — reconcile before declaring the payment cancelled`,
      );
    }
  }

  async refundPayment(
    externalId: string,
    amount: number,
    currency: string,
    secrets: PaymentSecrets,
    idempotencyKey?: string,
  ): Promise<ProviderRefundResult> {
    this.requireRub("refund", currency);
    // T2: EACQ refunds through Cancel, and the deduplication key is the BODY
    // field ExternalRequestId (the same stable key on every retry), not a
    // header.
    const result = await this.call(secrets, "Cancel", {
      PaymentId: externalId,
      Amount: Math.round(amount * 100),
      ...(idempotencyKey === undefined ? {} : { ExternalRequestId: idempotencyKey }),
    });
    this.requireFields("Cancel", result, [["Status", "status"]]);
    this.requireSamePayment("Cancel", result, externalId);
    const status = String(result["Status"]);
    const normalized = refundStatusOf(status);
    return {
      status: normalized,
      // Only a finished refund has an object worth confirming later; a
      // non-final answer keeps the intent in the Core lifecycle.
      ...(normalized === "SUCCEEDED"
        ? { providerRefundId: String(result["RefundId"] ?? `${externalId}:${result["Status"]}`) }
        : {}),
    };
  }

  verifyCallback(request: InboundRequestView, secrets: PaymentSecrets): void {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(request.rawBody) as Record<string, unknown>;
    } catch {
      throw new PaymentError("PAYMENT_INBOUND_INVALID", "tbank notification is not JSON");
    }
    const expected = String(body["Token"] ?? "");
    const actual = requestToken(body, secrets.values["password"] ?? "");
    const a = Buffer.from(expected);
    const b = Buffer.from(actual);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new PaymentError("PAYMENT_INBOUND_INVALID", "tbank notification token mismatch");
    }
  }

  parseCallback(request: InboundRequestView): ParsedCallback {
    const body = JSON.parse(request.rawBody) as {
      PaymentId?: string | number;
      OrderId?: string;
      Success?: boolean;
      Status?: string;
      Amount?: number;
      NotificationId?: string | number;
    };
    const providerStatus = body.Status ?? "";
    const outcome: NormalizedProviderOutcome =
      body.Success === true && providerStatus === "CONFIRMED"
        ? "SUCCEEDED"
        : body.Success === false
          ? "FAILED"
          : statusOf(providerStatus);
    return {
      providerEventId:
        body.NotificationId === undefined
          ? `tbank:${String(body.PaymentId ?? "")}:${providerStatus}`
          : String(body.NotificationId),
      externalPaymentId: body.PaymentId === undefined ? null : String(body.PaymentId),
      idempotencyKey: body.OrderId ?? null,
      outcome,
      providerStatus,
      ...(body.Amount === undefined ? {} : { amount: body.Amount / 100 }),
      currency: SUPPORTED_CURRENCY,
    };
  }
}


/** Composition factory (ADR-0017 S5): resolved by the trusted catalog's
 * payment_provider registration. Configuration lives in provider instances
 * (payment_provider_instance), so the factory takes no platform input. */
export function createTBankProvider(): TBankProvider {
  return new TBankProvider();
}