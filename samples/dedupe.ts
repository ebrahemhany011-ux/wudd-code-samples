/**
 * dedupe.ts
 *
 * Every inbound message arrives more than once. Webhooks are retried when an
 * endpoint is slow, mobile clients resend after a timeout, a queue delivers at
 * least once, and a redeploy replays whatever was in flight. Without a guard,
 * one message becomes two replies.
 *
 * The rules that actually hold:
 *
 *   1. The source of truth is a unique constraint in the database, not a
 *      Set in memory. Two instances do not share a Set, and a restart empties
 *      it. The database is the only place that sees every instance at once.
 *
 *   2. The key is (channel, account, provider_message_id) - not the text.
 *      The same words can legitimately be sent twice by a person; the same
 *      provider id can not. Hashing the triple keeps the index small and the
 *      key fixed-width, and it means a long id never becomes part of a URL.
 *
 *   3. Claiming is an insert with `on conflict do nothing returning`. If the
 *      insert returns a row, this caller won the claim and owns the work. If it
 *      returns nothing, someone else has it: drop the message silently.
 *
 *   4. The claim row is written before the work starts, not after. Writing it
 *      afterwards leaves exactly the window the guard exists to close.
 */

export type Sql = <T = unknown>(
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T[]>;

export interface InboundMessage {
  channel: 'telegram' | 'whatsapp' | 'web' | string;
  /** Internal account id, never the raw phone number or username. */
  accountId: string;
  /** The id the provider gives the message. Stable across retries. */
  providerMessageId: string;
}

/**
 * Set up once, at migration time.
 *
 * A plain unique index is enough because the key is already a hash; there is no
 * need to store the provider id itself, and a hash column keeps the index small
 * when ids are long.
 */
export const DEDUPE_SCHEMA = `
  create table if not exists inbound_claims (
    dedupe_key   text        primary key,
    channel      text        not null,
    account_id   text        not null,
    claimed_at   timestamptz not null default now()
  );

  -- Claims are only needed for as long as a provider might retry. Pruning
  -- keeps the table from growing without bound; 30 days is comfortably longer
  -- than any provider's retry window.
  create index if not exists inbound_claims_age_idx on inbound_claims (claimed_at);
`;

/** Deterministic key: same message -> same hash, on any instance. */
export async function dedupeKey(message: InboundMessage): Promise<string> {
  const material = `${message.channel}\u0000${message.accountId}\u0000${message.providerMessageId}`;
  const bytes = new TextEncoder().encode(material);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ClaimResult {
  /** True when this caller is the one that should process the message. */
  first: boolean;
  key: string;
}

/**
 * Claim a message for processing. Safe to call from any number of workers.
 */
export async function claimInbound(sql: Sql, message: InboundMessage): Promise<ClaimResult> {
  const key = await dedupeKey(message);

  const rows = await sql<{ dedupe_key: string }>`
    insert into inbound_claims (dedupe_key, channel, account_id)
    values (${key}, ${message.channel}, ${message.accountId})
    on conflict (dedupe_key) do nothing
    returning dedupe_key
  `;

  return { first: rows.length > 0, key };
}

/**
 * Release a claim.
 *
 * Only for a failure that means "this message was never really handled": the
 * provider call itself failed, the process died before doing anything. If the
 * work partly happened, keep the claim - a duplicate reply is worse than a
 * missed retry, and the reply path has its own idempotency.
 */
export async function releaseClaim(sql: Sql, key: string): Promise<void> {
  await sql`delete from inbound_claims where dedupe_key = ${key}`;
}
