/**
 * bot-guard.ts
 *
 * When a service runs on several chat bots at once, the question "which bot is
 * this account on?" has to be answered the same way every time, by the server.
 *
 * The rules, in order of how much they matter:
 *
 *   1. The account is assigned a bot at signup - the least loaded healthy one.
 *      The person does not choose, because a popular bot would starve while the
 *      others sat idle.
 *
 *   2. An update that arrives on the wrong bot is never processed. It gets one
 *      short reply with the link to the right bot, and nothing else. A bot that
 *      chats anyway would fork the conversation into two histories.
 *
 *   3. The only exception is a dead bot. If the assigned bot is unhealthy, the
 *      account is moved once, atomically, and the move is logged. Failover is
 *      the server's decision too.
 *
 * All of it is a single row on the account, so it survives restarts and reads
 * without a lookup table.
 */

export type Sql = <T = unknown>(
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T[]>;

export interface BotRow {
  id: string;
  username: string;
  healthy: boolean;
  /** Rough load signal, kept in sync by the sender. */
  load: number;
}

export interface AccountRow {
  id: string;
  botId: string | null;
}

export type GuardDecision =
  | { action: 'process'; botId: string }
  | { action: 'redirect'; correctBotUsername: string }
  | { action: 'reassign'; fromBotId: string; toBotId: string };

/**
 * Pick the least loaded healthy bot.
 *
 * The ORDER BY load is not enough on its own: two signups at the same instant
 * can both read the same row and both pick the same bot. Doing the increment
 * inside the same statement means the second caller sees the first one's
 * increase and lands on the next bot.
 */
export async function assignBot(sql: Sql): Promise<BotRow> {
  const [bot] = await sql<BotRow>`
    update bots
       set load = load + 1
     where id = (
       select id from bots
        where healthy = true
        order by load asc, id asc
        limit 1
        for update skip locked
     )
    returning id, username, healthy, load
  `;

  if (!bot) throw new Error('no healthy bot available');
  return bot;
}

/** Called once, at signup. Stores the assignment on the account row. */
export async function assignBotToAccount(sql: Sql, accountId: string): Promise<BotRow> {
  const bot = await assignBot(sql);
  await sql`update accounts set bot_id = ${bot.id} where id = ${accountId}`;
  return bot;
}

/**
 * Decide what to do with an update that just arrived on `incomingBotId`.
 *
 * The healthy check is a single row read on purpose: it happens on every
 * message, so it must not become a join or a cache with its own failure mode.
 */
export async function guard(
  sql: Sql,
  account: AccountRow,
  incomingBotId: string,
): Promise<GuardDecision> {
  const [incoming] = await sql<BotRow>`
    select id, username, healthy, load from bots where id = ${incomingBotId}
  `;

  // No assignment yet (an account created before the bot pool existed, or a
  // signup that crashed halfway). Treat the first bot the person writes to as
  // their bot instead of bouncing them around.
  if (!account.botId) {
    await sql`update accounts set bot_id = ${incomingBotId} where id = ${account.id}`;
    return { action: 'process', botId: incomingBotId };
  }

  if (account.botId === incomingBotId) {
    return { action: 'process', botId: incomingBotId };
  }

  // Wrong bot, but the assigned one is fine: redirect and stop. No chat, no
  // side effects, no logging of the message body.
  const [assigned] = await sql<BotRow>`
    select id, username, healthy, load from bots where id = ${account.botId}
  `;
  if (assigned?.healthy) {
    return { action: 'redirect', correctBotUsername: assigned.username };
  }

  // Assigned bot is down: move the account to the incoming bot, which is by
  // definition reachable, and let the message through.
  await sql`
    update accounts
       set bot_id = ${incomingBotId}
     where id = ${account.id}
       and bot_id = ${account.botId}
  `;
  await sql`
    update bots set load = greatest(load - 1, 0) where id = ${account.botId}
  `;
  await sql`
    update bots set load = load + 1 where id = ${incomingBotId}
  `;

  return { action: 'reassign', fromBotId: account.botId, toBotId: incomingBotId };
}

/** The one reply a wrong bot is allowed to send. */
export function redirectText(correctBotUsername: string): string {
  return `This is not your bot. Continue here: https://t.me/${correctBotUsername}`;
}
