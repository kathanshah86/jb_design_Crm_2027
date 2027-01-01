export type BroadcastFailureCategory =
  | 'payment'
  | 'rate_limit'
  | 'crm_or_transient'
  | 'missing_parameter'
  | 'undeliverable'
  | 'invalid_phone';

export interface BroadcastFailureClassification {
  category: BroadcastFailureCategory;
  /**
   * True when retrying later can succeed (payment/account billing,
   * Meta rate limits, or CRM/network/transient server errors).
   * False for permanent recipient/template errors (missing parameters,
   * undeliverable numbers, opt-outs, invalid phone numbers).
   */
  retryable: boolean;
}

/** True when Meta rejected due to throughput or 24h tier limits (130429 / 80007 / 131056). */
export function isRateLimitError(message: string | null | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes('130429') ||
    lower.includes('80007') ||
    lower.includes('131056') ||
    lower.includes('rate limit') ||
    lower.includes('too many messages')
  );
}

/** True when Meta rejected due to WhatsApp Business payment/billing eligibility (131042). */
export function isPaymentIssueError(message: string | null | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes('131042') ||
    lower.includes('business eligibility payment issue') ||
    lower.includes('payment issue') ||
    lower.includes('payment method')
  );
}

/**
 * Classify a broadcast failure message as retryable (payment / rate-limit /
 * CRM / transient) vs permanently non-retryable (missing parameters /
 * undeliverable / invalid phone).
 */
export function classifyBroadcastFailure(
  errorMessage: string | null | undefined,
): BroadcastFailureClassification {
  if (isPaymentIssueError(errorMessage)) {
    return { category: 'payment', retryable: true };
  }
  if (isRateLimitError(errorMessage)) {
    return { category: 'rate_limit', retryable: true };
  }

  const lower = (errorMessage ?? '').toLowerCase();

  // Check transient Meta / CRM codes before keyword checks ("Service unavailable"
  // 131016 is a temporary Meta outage, unlike recipient-level 131026).
  if (lower.includes('131016') || lower.includes('131000')) {
    return { category: 'crm_or_transient', retryable: true };
  }

  if (
    lower.includes('131008') ||
    lower.includes('131009') ||
    lower.includes('132000') ||
    lower.includes('132001') ||
    lower.includes('132005') ||
    lower.includes('132007') ||
    lower.includes('132012') ||
    lower.includes('132015') ||
    lower.includes('132016') ||
    lower.includes('required parameter') ||
    lower.includes('parameter is missing') ||
    lower.includes('parameter value') ||
    lower.includes('number of parameters')
  ) {
    return { category: 'missing_parameter', retryable: false };
  }

  if (
    lower.includes('no valid phone number') ||
    lower.includes('invalid phone') ||
    lower.includes('131030')
  ) {
    return { category: 'invalid_phone', retryable: false };
  }

  if (
    lower.includes('131026') ||
    lower.includes('131021') ||
    lower.includes('131031') ||
    lower.includes('131047') ||
    lower.includes('131049') ||
    lower.includes('131050') ||
    lower.includes('131051') ||
    lower.includes('131052') ||
    lower.includes('131053') ||
    lower.includes('130472') ||
    lower.includes('undeliverable') ||
    lower.includes('unavailable') ||
    lower.includes('not on whatsapp') ||
    lower.includes('healthy ecosystem engagement') ||
    lower.includes('opted out') ||
    lower.includes('stopped marketing')
  ) {
    return { category: 'undeliverable', retryable: false };
  }

  return { category: 'crm_or_transient', retryable: true };
}

export function isRetryableFailure(
  errorMessage: string | null | undefined,
): boolean {
  return classifyBroadcastFailure(errorMessage).retryable;
}
