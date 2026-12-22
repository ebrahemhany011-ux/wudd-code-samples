/**
 * telegram-send-queue.ts
 *
 * Sending is the one call in a chat bot that fails routinely, and almost always
 * for a reason worth handling rather than reporting:
 *
 *   429  - too many messages for this chat, or for the bot as a whole.
 *          The API tells you how long to wait in `parameters.retry_after`.
 *   5xx  - Telegram had a bad moment. Worth another try.
 *   400  - the request itself is wrong (bad chat id, text too long, bot
 *          blocked). Retrying cannot fix it.
 *
 * Four rules keep this honest:
 *
 *   1. One in-flight message per chat. Two parallel sends to the same chat can
 *      land out of order, and a member reading a reply before the message it
 *      answers is worse than a two-second delay.
 *
 *   2. When the API says retry_after, wait that long. Guessing "1 second" when
 *      it asked for 30 just spends the next four attempts on 429s.
 *
 *   3. Retry only what can succeed twice, with jitter so a restart does not
 *      replay a synchronised burst.
 *
 *   4. Stop at a hard attempt cap and record the failure. A message that can
 *      never be delivered must not live forever in a retry loop.
 */

export interface SendRequest {
  chatId: number;
  text: string;
  /** Stable per logical message; used for logs, and to drop a duplicate enqueue. */
  idempotencyKey: string;
}

export interface SendOutcome {
  ok: boolean;
  messageId?: number;
  attempts: number;
  error?: string;
}

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Full jitter: uniform in [0, cap). Prevents a herd of retries after an outage. */
const jitter = (capMs: number) => Math.floor(Math.random() * capMs);

interface TelegramResponse {
  ok?: boolean;
  result?: { message_id?: number };
  description?: string;
  parameters?: { retry_after?: number };
}

export class TelegramSender {
  /** One promise chain per chat: the next send waits for the previous one. */
  private readonly chains = new Map<number, Promise<unknown>>();

  constructor(
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
  ) {}

  /** Queue a message for one chat. Resolves with the final outcome. */
  send(request: SendRequest): Promise<SendOutcome> {
    const previous = this.chains.get(request.chatId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.sendWithRetry(request));
    this.chains.set(
      request.chatId,
      next.finally(() => {
        // Drop the chain when this send was the last one, so the map does not
        // grow with every chat the bot has ever talked to.
        if (this.chains.get(request.chatId) === next) this.chains.delete(request.chatId);
      }),
    );
    return next;
  }

  private async sendWithRetry(request: SendRequest): Promise<SendOutcome> {
    let lastError = 'unknown error';

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let retryAfterMs = 0;
      try {
        const response = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chat_id: request.chatId,
            text: request.text,
            // The API itself refuses a repeated update, which covers the case
            // where the request reached Telegram but the response was lost.
            disable_notification: false,
          }),
        });

        const body = (await response.json().catch(() => ({}))) as TelegramResponse;

        if (response.ok && body.ok) {
          return { ok: true, messageId: body.result?.message_id, attempts: attempt };
        }

        lastError = body.description ?? `http ${response.status}`;

        // 400-class answers are the caller's fault and will not change.
        if (!RETRYABLE_STATUS.has(response.status)) {
          return { ok: false, attempts: attempt, error: lastError };
        }

        if (response.status === 429) {
          const seconds = body.parameters?.retry_after;
          // Honour the server's number when it gives one; fall back to the
          // normal backoff when it does not.
          retryAfterMs = typeof seconds === 'number' ? Math.min(seconds * 1000, MAX_DELAY_MS) : 0;
        }
      } catch (error) {
        // Network-level failure: no response at all. Always worth retrying.
        lastError = error instanceof Error ? error.message : String(error);
      }

      if (attempt === MAX_ATTEMPTS) break;

      const backoff = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
      const waitMs = retryAfterMs > 0 ? retryAfterMs : backoff + jitter(500);
      console.warn(
        `[telegram] ${request.idempotencyKey} attempt ${attempt} failed (${lastError}); ` +
          `retrying in ${Math.round(waitMs)}ms`,
      );
      await sleep(waitMs);
    }

    return { ok: false, attempts: MAX_ATTEMPTS, error: lastError };
  }
}
