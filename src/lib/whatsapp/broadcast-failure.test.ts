import { describe, expect, it } from 'vitest';
import {
  classifyBroadcastFailure,
  isPaymentIssueError,
  isRateLimitError,
  isRetryableFailure,
} from './broadcast-failure';

describe('broadcast-failure classification', () => {
  it('treats Meta 131042 Business eligibility payment issue as retryable payment failure', () => {
    const msg =
      '[131042] Business eligibility payment issue: Message failed to send because there were one or more errors related to your payment method.';
    expect(isPaymentIssueError(msg)).toBe(true);
    expect(classifyBroadcastFailure(msg)).toEqual({
      category: 'payment',
      retryable: true,
    });
    expect(isRetryableFailure(msg)).toBe(true);
  });

  it('treats 130429 rate limits and CRM/transient errors as retryable', () => {
    expect(
      classifyBroadcastFailure(
        '[130429] Rate limit hit: too many messages sent in a short period of time.',
      ),
    ).toEqual({ category: 'rate_limit', retryable: true });

    expect(
      classifyBroadcastFailure('[131016] Service unavailable'),
    ).toEqual({ category: 'crm_or_transient', retryable: true });

    expect(classifyBroadcastFailure('API request failed')).toEqual({
      category: 'crm_or_transient',
      retryable: true,
    });
  });

  it('marks missing parameters, undeliverable numbers, and invalid phones as non-retryable', () => {
    expect(
      classifyBroadcastFailure('(#131008) Required parameter is missing'),
    ).toEqual({ category: 'missing_parameter', retryable: false });

    expect(
      classifyBroadcastFailure('[131026] Message undeliverable: Message Undeliverable.'),
    ).toEqual({ category: 'undeliverable', retryable: false });

    expect(
      classifyBroadcastFailure('No valid phone number on contact'),
    ).toEqual({ category: 'invalid_phone', retryable: false });

    expect(isRateLimitError('[130429] Rate limit hit')).toBe(true);
  });
});
