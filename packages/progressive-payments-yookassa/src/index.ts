// YooKassa real adapter (PAY-T010 batch 2026-10-02).
// API: https://yookassa.ru/developers/api — Basic auth (shopId:secretKey),
// `Idempotence-Key` header on mutating calls; amounts as "100.00" strings.
// Notifications carry no cryptographic signature; YooKassa documents fixed
// source IP ranges instead — verification is a CIDR allowlist over the
// forwarded client IP (fail-closed: unlisted IPs are rejected).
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

const DEFAULT_API_BASE = "https://api.yookassa.ru/v3";
/**
 * YooKassa documented notification sources — the COMPLETE list from
 * https://yookassa.ru/developers/using-api/webhooks (IPv4 ranges/singles and
 * one IPv6 range). An incomplete list silently drops legitimate confirmations.
 */
const DEFAULT_ALLOWED_IPS = [
  "185.71.76.0/27",
  "185.71.77.0/27",
  "77.75.153.0/25",
  "77.75.156.11",
  "77.75.156.35",
  "77.75.154.128/25",
  "2a02:5180::/32",
];

function statusOf(providerStatus: string): NormalizedProviderOutcome {
  if (providerStatus === "succeeded") return "SUCCEEDED";
  if (providerStatus === "canceled") return "FAILED";
  return "PENDING"; // pending / waiting_for_capture
}

function refundStatusOf(status: unknown): NormalizedProviderOutcome {
  if (status === "succeeded") return "SUCCEEDED";
  if (status === "canceled") return "FAILED";
  return "PENDING";
}

interface YooKassaPayment {
  id: string;
  payment_id?: string;
  status: string;
  paid?: boolean;
  amount?: { value?: string; currency?: string };
  confirmation?: { type?: string; confirmation_url?: string };
  metadata?: { pcms_payment_id?: string };
}

function refundIdentity(object: YooKassaPayment) {
  const value = object.amount?.value;
  const currency = object.amount?.currency;
  if (
    typeof object.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(object.id) ||
    typeof object.payment_id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(object.payment_id) ||
    typeof value !== "string" || !/^(0|[1-9]\d{0,11})\.\d{2}$/.test(value) || Number(value) <= 0 ||
    typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)
  ) throw new PaymentError("PAYMENT_INBOUND_INVALID", "invalid YooKassa refund identity or amount");
  return {
    externalRefundId: object.id,
    externalPaymentId: object.payment_id,
    amount: Number(value),
    currency,
  };
}

function confirmationUrl(payment: YooKassaPayment): string | undefined {
  const confirmation = payment.confirmation;
  if (payment.status !== "pending" || confirmation?.type !== "redirect") return undefined;
  const raw = confirmation.confirmation_url;
  if (typeof raw !== "string" || /[\s\\]/.test(raw)) return undefined;
  const url = URL.parse(raw);
  if (
    !url ||
    (url.origin !== "https://yoomoney.ru" && url.origin !== "https://yookassa.ru") ||
    !url.pathname.startsWith("/checkout/") ||
    url.username ||
    url.password
  )
    return undefined;
  return url.href;
}

function receiptFor(input: Pick<ProviderCreateInput, "amount" | "currency" | "receipt">) {
  const receipt = input.receipt;
  if (receipt === undefined) return undefined;
  const { email, phone } = receipt.customer ?? {};
  if (
    (!email && !phone) ||
    (email !== undefined && (typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(email))) ||
    (phone !== undefined && (typeof phone !== "string" || !/^\d{4,15}$/.test(phone))) ||
    !Array.isArray(receipt.items) ||
    receipt.items.length < 1 ||
    receipt.items.length > 100
  )
    throw new PaymentError("PAYMENT_REQUEST_INVALID", "invalid receipt contact or item count");

  let total = 0;
  const items = receipt.items.map((item) => {
    if (
      !item ||
      typeof item.description !== "string" ||
      !item.description.trim() ||
      item.description.length > 128 ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      !Number.isSafeInteger(item.unitAmountMinor) ||
      item.unitAmountMinor < 1 ||
      !Number.isSafeInteger(item.vatCode) ||
      item.vatCode < 1 ||
      typeof item.paymentMode !== "string" ||
      !/^[a-z_]{1,32}$/.test(item.paymentMode) ||
      typeof item.paymentSubject !== "string" ||
      !/^[a-z_]{1,64}$/.test(item.paymentSubject)
    )
      throw new PaymentError("PAYMENT_REQUEST_INVALID", "invalid receipt item");
    total += item.unitAmountMinor * item.quantity;
    return {
      description: item.description,
      quantity: String(item.quantity),
      amount: { value: (item.unitAmountMinor / 100).toFixed(2), currency: input.currency },
      vat_code: item.vatCode,
      payment_mode: item.paymentMode,
      payment_subject: item.paymentSubject,
    };
  });
  if (!Number.isSafeInteger(total) || total !== Math.round(input.amount * 100))
    throw new PaymentError("PAYMENT_REQUEST_INVALID", "receipt total differs from payment amount");
  return { customer: { email, phone }, items };
}

/** Parsed address: 4 = IPv4 (32 bits), 6 = IPv6 (128 bits). */
interface ParsedAddress {
  readonly version: 4 | 6;
  readonly bits: bigint;
}

function parseIPv4(value: string): bigint | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  let out = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    out = (out << 8n) | BigInt(octet);
  }
  return out;
}

function parseIPv6(value: string): bigint | null {
  const [headRaw, tailRaw] = value.split("::");
  if (value.split("::").length > 2) return null;
  const toGroups = (chunk: string): number[] | null => {
    if (chunk === "") return [];
    const out: number[] = [];
    for (const group of chunk.split(":")) {
      // A trailing dotted-quad (::ffff:185.71.76.5) occupies two groups.
      if (group.includes(".")) {
        const v4 = parseIPv4(group);
        if (v4 === null) return null;
        out.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const head = toGroups(headRaw ?? "");
  const tail = tailRaw === undefined ? [] : toGroups(tailRaw);
  if (head === null || tail === null) return null;
  const missing = 8 - head.length - tail.length;
  if (tailRaw === undefined) {
    if (head.length !== 8) return null;
  } else if (missing < 1) {
    return null;
  }
  const groups = [...head, ...new Array<number>(Math.max(missing, 0)).fill(0), ...tail];
  let out = 0n;
  for (const group of groups) out = (out << 16n) | BigInt(group);
  return out;
}

/** IPv4-mapped IPv6 (::ffff:a.b.c.d) as its IPv4 value, else null. */
function ipv4FromMapped(value: bigint): bigint | null {
  const prefix = value >> 32n;
  return prefix === 0xffffn ? (value & 0xffffffffn) : null;
}

function parseAddress(value: string): ParsedAddress | null {
  const trimmed = value.trim().replace(/^\[|\]$/g, "");
  if (trimmed === "") return null;
  if (trimmed.includes(":")) {
    const bits = parseIPv6(trimmed);
    return bits === null ? null : { version: 6, bits };
  }
  const bits = parseIPv4(trimmed);
  return bits === null ? null : { version: 4, bits };
}

/**
 * Strict IPv4/IPv6 CIDR membership. Anything malformed on either side is "no
 * match" — an unparseable allowlist entry can never widen access, and a custom
 * IPv6 range works exactly like an IPv4 one (review Y5).
 */
function ipInCidr(ip: string, cidr: string): boolean {
  const address = parseAddress(ip);
  // B5: exactly one separator, a non-empty decimal mask and no stray text.
  // "185.71.76.0/" used to read as /0 and trusted every IPv4 address.
  const parts = cidr.trim().split("/");
  if (parts.length > 2) return false;
  const rangeRaw = parts[0];
  if (address === null || rangeRaw === undefined || rangeRaw === "") return false;
  const range = parseAddress(rangeRaw);
  if (range === null) return false;
  const bitsRaw = parts.length === 2 ? parts[1] : undefined;
  if (bitsRaw !== undefined && !/^\d{1,3}$/.test(bitsRaw)) return false;
  const prefix = bitsRaw === undefined ? (range.version === 4 ? 32 : 128) : Number(bitsRaw);
  const width = range.version === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > width) return false;
  // Accept an IPv4-mapped IPv6 peer against IPv4 ranges (Node/proxies present
  // loopback and some peers that way); the address family must still agree.
  if (address.version !== range.version) {
    if (address.version === 6 && range.version === 4) {
      const mapped = ipv4FromMapped(address.bits);
      if (mapped === null) return false;
      const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(32 - prefix);
      return (mapped & mask) === (range.bits & mask);
    }
    return false;
  }
  const shift = BigInt(width - prefix);
  const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << shift;
  return (address.bits & mask) === (range.bits & mask);
}

function clientIpOf(request: InboundRequestView): string | null {
  const forwarded = request.headers["x-forwarded-for"] ?? request.headers["X-Forwarded-For"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0]?.trim() ?? null;
  }
  const real = request.headers["x-real-ip"] ?? request.headers["X-Real-Ip"];
  return typeof real === "string" && real.length > 0 ? real : null;
}

export class YooKassaProvider implements PaymentProvider {
  readonly providerType = "yookassa";
  readonly acceptsReceipt = true;
  readonly requiresPartialRefundReceipt = true;
  readonly secretRequirements = ["shopId", "secretKey"] as const;
  /** The shop id identifies the MERCHANT ACCOUNT; the secret key rotates. */
  readonly merchantIdentitySlots = ["shopId"] as const;
  /** Only the documented API origin: a saved secret never goes elsewhere. */
  readonly trustedEndpointOrigins = ["https://api.yookassa.ru"] as const;
  /** Where historical (pre-policy) calls actually went: the built-in default. */
  readonly defaultEndpointOrigins = ["https://api.yookassa.ru"] as const;
  readonly configSchema: Record<string, unknown> = {
    type: "object",
    additionalProperties: false,
    properties: {
      apiBase: { type: "string", description: "default https://api.yookassa.ru/v3" },
      allowedIps: {
        type: "array",
        items: { type: "string" },
        description: "webhook source CIDR allowlist; defaults to the documented YooKassa ranges",
      },
    },
  };

  private readonly config: { apiBase?: string; allowedIps?: readonly string[] };

  constructor(config: { apiBase?: string; allowedIps?: readonly string[] } = {}) {
    this.config = config;
  }

  /**
   * B5: a malformed allowlist entry must be visible, not silently ignored: it
   * is reported as a config issue so readiness refuses the connection instead
   * of trusting whatever the typo happens to match.
   */
  invalidAllowedIps(): readonly string[] {
    return this.invalidEntries(this.config.allowedIps ?? DEFAULT_ALLOWED_IPS);
  }

  private invalidEntries(entries: readonly string[]): readonly string[] {
    return entries.filter((entry) => {
      const parts = entry.trim().split("/");
      if (parts.length > 2) return true;
      const range = parts[0];
      if (range === undefined || range === "" || parseAddress(range) === null) return true;
      const bits = parts.length === 2 ? parts[1] : undefined;
      if (bits === undefined) return false;
      return !/^\d{1,3}$/.test(bits) || Number(bits) > (range.includes(":") ? 128 : 32);
    });
  }

  /** B5: malformed allowlist entries are a configuration defect, so readiness
   * refuses them instead of evaluating a half-broken trust boundary. */
  configDiagnostics(config: Readonly<Record<string, unknown>>): readonly string[] {
    const raw = config["allowedIps"];
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) return ["allowedIps: must be a list"];
    const invalid = this.invalidEntries(raw.filter((e): e is string => typeof e === "string"));
    return invalid.length === 0
      ? []
      : [`allowedIps: malformed entries ${invalid.join(", ")}`];
  }

  /** CORE-PAYMENTS-ADMIN-CONFIG-01: a fresh adapter per call carrying THIS
   * connection's saved settings. */
  withConfig(config: Readonly<Record<string, unknown>>): YooKassaProvider {
    const apiBase = typeof config["apiBase"] === "string" ? config["apiBase"] : undefined;
    const allowedIpsRaw = config["allowedIps"];
    const allowedIps = Array.isArray(allowedIpsRaw)
      ? allowedIpsRaw.filter((entry): entry is string => typeof entry === "string")
      : undefined;
    return new YooKassaProvider({
      ...(apiBase === undefined ? {} : { apiBase }),
      ...(allowedIps === undefined ? {} : { allowedIps }),
    });
  }

  capabilities(): PaymentProviderCapabilities {
    return {
      cancel: true,
      refund: true,
      providerIdempotency: true,
      // Documented: the key deduplicates for 24 hours, after which the same
      // request is processed as a new one (interaction-format §idempotency).
      providerIdempotencyWindowSeconds: 24 * 60 * 60,
      statusSync: true,
    };
  }

  private auth(secrets: PaymentSecrets): string {
    const shopId = secrets.values["shopId"] ?? "";
    const secretKey = secrets.values["secretKey"] ?? "";
    return `Basic ${Buffer.from(`${shopId}:${secretKey}`).toString("base64")}`;
  }

  private async call(
    secrets: PaymentSecrets,
    path: string,
    init: { method: string; body?: unknown; idempotencyKey?: string; signal?: AbortSignal },
  ): Promise<YooKassaPayment> {
    const base = this.config.apiBase ?? DEFAULT_API_BASE;
    const response = await fetch(`${base}${path}`, {
      method: init.method,
      redirect: "error",
      ...(init.signal === undefined ? {} : { signal: init.signal }),
      headers: {
        authorization: this.auth(secrets),
        "content-type": "application/json",
        ...(init.idempotencyKey === undefined ? {} : { "idempotence-key": init.idempotencyKey }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    if (!response.ok) {
      // Review Y3: YooKassa documents that HTTP 500 does NOT say whether the
      // operation succeeded — the result must be established separately. Such
      // answers (and throttling) are UNKNOWN outcomes, never a validation
      // refusal that would free the amount for a second attempt.
      // Never include the provider body (which can echo fiscal fields) in diagnostics.
      if (path === "/refunds" && response.status === 400) {
        const result = await response.json().catch(() => null) as { parameter?: unknown } | null;
        if (typeof result?.parameter === "string" && /^receipt(?:$|[.\[])/.test(result.parameter))
          throw new PaymentError("PAYMENT_REQUEST_INVALID", "RECEIPT_REJECTED");
      }
      const unknown = response.status >= 500 || [408, 409, 429].includes(response.status);
      throw new PaymentError(
        unknown ? "PAYMENT_PROVIDER_UNAVAILABLE" : "PAYMENT_REQUEST_INVALID",
        `yookassa ${init.method} ${path} → HTTP ${response.status}${
          unknown ? " (outcome unknown; reconcile before retrying)" : ""
        }`,
      );
    }
    return (await response.json()) as YooKassaPayment;
  }

  async createPayment(
    input: ProviderCreateInput,
    secrets: PaymentSecrets,
  ): Promise<ProviderCreateResult> {
    const returnUrl = input.returnUrl ?? input.callbackUrl;
    const receipt = receiptFor(input);
    const payment = await this.call(secrets, "/payments", {
      method: "POST",
      idempotencyKey: input.idempotencyKey,
      body: {
        amount: { value: input.amount.toFixed(2), currency: input.currency },
        capture: true,
        ...(input.description === undefined ? {} : { description: input.description }),
        metadata: { pcms_payment_id: input.paymentId },
        ...(receipt === undefined ? {} : { receipt }),
        confirmation: {
          type: "redirect",
          ...(returnUrl === undefined ? {} : { return_url: returnUrl }),
        },
      },
    });
    const paymentUrl = confirmationUrl(payment);
    return {
      externalId: payment.id,
      status: statusOf(payment.status),
      ...(paymentUrl === undefined ? {} : { paymentUrl }),
      ...(typeof payment.status === "string" ? { providerStatus: payment.status } : {}),
    };
  }

  async getPayment(
    externalId: string,
    secrets: PaymentSecrets,
    expected?: Pick<ProviderCreateInput, "paymentId" | "amount" | "currency">,
  ): Promise<{ status: NormalizedProviderOutcome; providerStatus?: string } | null> {
    let payment: YooKassaPayment;
    try {
      payment = await this.call(secrets, `/payments/${encodeURIComponent(externalId)}`, {
        method: "GET",
      });
    } catch {
      return null;
    }
    if (
      payment.id !== externalId ||
      (payment.status === "succeeded" && payment.paid !== true) ||
      (expected !== undefined &&
        (payment.amount?.value !== expected.amount.toFixed(2) ||
          payment.amount?.currency !== expected.currency ||
          (payment.metadata?.pcms_payment_id !== undefined &&
            payment.metadata.pcms_payment_id !== expected.paymentId)))
    )
      throw new PaymentError("PAYMENT_INBOUND_INVALID", "YooKassa payment identity or amount mismatch");
    return { status: statusOf(payment.status), providerStatus: payment.status };
  }

  async cancelPayment(externalId: string, secrets: PaymentSecrets): Promise<void> {
    await this.call(secrets, `/payments/${encodeURIComponent(externalId)}/cancel`, {
      method: "POST",
      // YooKassa requires Idempotence-Key on POST. It must be stable for THE
      // SAME cancellation, so a retry replays one operation instead of asking
      // for a second one.
      idempotencyKey: `pcms-cancel-${externalId}`,
    });
  }

  async refundPayment(
    externalId: string,
    amount: number,
    currency: string,
    secrets: PaymentSecrets,
    idempotencyKey?: string,
    receipt?: ProviderCreateInput["receipt"],
  ): Promise<ProviderRefundResult> {
    const fiscal = receipt && receiptFor({ receipt, amount, currency });
    // Official contract: POST /v3/refunds with payment_id and amount
    // (https://yookassa.ru/developers/api#create_refund). The idempotency key
    // is the refund intent's stable key, so a retry replays the same refund.
    const refund = await this.call(secrets, "/refunds", {
      method: "POST",
      idempotencyKey: idempotencyKey ?? `refund-${externalId}-${amount}`,
      body: {
        payment_id: externalId,
        amount: { value: amount.toFixed(2), currency },
        ...(fiscal && { receipt: fiscal }),
      },
    });
    if (fiscal) {
      const verified = refundIdentity(refund);
      if (verified.externalPaymentId !== externalId || verified.amount !== amount || verified.currency !== currency)
        throw new PaymentError("PAYMENT_INBOUND_INVALID", "unexpected refund confirmation");
    }
    // Review Y2: the provider's own refund status decides. "canceled" means
    // the money did NOT come back; "pending" is not a confirmation.
    return { providerRefundId: refund.id, status: refundStatusOf(refund.status) };
  }

  /** Documented refund lookup: GET /v3/refunds/{refund_id}. */
  async getRefund(refundId: string, secrets: PaymentSecrets) {
    let refund: YooKassaPayment;
    try {
      refund = await this.call(secrets, `/refunds/${encodeURIComponent(refundId)}`, {
        method: "GET",
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      // An unknown/transport answer is "cannot confirm", never a verdict.
      return null;
    }
    if (refund.id !== refundId)
      throw new PaymentError("PAYMENT_INBOUND_INVALID", "YooKassa refund id mismatch");
    return {
      ...refundIdentity(refund),
      status: refundStatusOf(refund.status),
      providerStatus: refund.status,
    };
  }

  verifyCallback(request: InboundRequestView): void {
    // B5: a malformed allowlist entry means the trust boundary is not what the
    // operator thinks it is — refuse instead of evaluating a half-broken list.
    const invalid = this.invalidAllowedIps();
    if (invalid.length > 0) {
      throw new PaymentError(
        "PAYMENT_INBOUND_INVALID",
        `yookassa notification allowlist contains malformed entries: ${invalid.join(", ")}`,
      );
    }
    const ip = clientIpOf(request);
    const allowed = this.config.allowedIps ?? DEFAULT_ALLOWED_IPS;
    if (ip === null || !allowed.some((cidr) => ipInCidr(ip, cidr))) {
      throw new PaymentError(
        "PAYMENT_INBOUND_INVALID",
        `yookassa notification from unlisted source IP: ${ip ?? "unknown"}`,
      );
    }
  }

  parseCallback(request: InboundRequestView): ParsedCallback {
    const body = JSON.parse(request.rawBody) as {
      event?: string;
      object?: YooKassaPayment & { metadata?: Record<string, string> };
    };
    const object: YooKassaPayment = body.object ?? { id: "", status: "" };
    if (body.event === "refund.succeeded") {
      if (object.status !== "succeeded")
        throw new PaymentError("PAYMENT_INBOUND_INVALID", "invalid YooKassa refund status");
      return {
        ...refundIdentity(object),
        providerEventId: `refund.succeeded:${object.id}`,
        idempotencyKey: null,
        outcome: "SUCCEEDED",
        providerStatus: object.status,
      };
    }
    // Never interpret another refund notification as a successful charge.
    if (body.event?.startsWith("refund.") || object.payment_id !== undefined)
      throw new PaymentError("PAYMENT_INBOUND_INVALID", "unsupported YooKassa refund event");
    const outcome = statusOf(object.status ?? "");
    return {
      providerEventId: `${body.event ?? "payment"}:${object.id}`,
      externalPaymentId: object.id ?? null,
      idempotencyKey:
        typeof object.metadata?.pcms_payment_id === "string"
          ? object.metadata.pcms_payment_id
          : null,
      outcome,
      providerStatus: object.status,
      ...(object.amount?.value === undefined
        ? {}
        : { amount: Number.parseFloat(object.amount.value) }),
      ...(object.amount?.currency === undefined ? {} : { currency: object.amount.currency }),
    };
  }
}


/** Composition factory (ADR-0017 S5): resolved by the trusted catalog's
 * payment_provider registration. Configuration lives in provider instances
 * (payment_provider_instance), so the factory takes no platform input. */
export function createYooKassaProvider(): YooKassaProvider {
  return new YooKassaProvider();
}
