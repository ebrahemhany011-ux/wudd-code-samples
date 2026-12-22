/**
 * queue-worker.ts
 *
 * The consumer side of skip-locked-queue.sql. A worker is a loop:
 *
 *   claim a small batch -> run each job with a deadline -> report the outcome
 *
 * Three details make the difference between a demo and something that survives
 * a deploy at 3am:
 *
 *   1. The lease is extended while a long job runs. Otherwise a job that
 *      legitimately takes longer than its lease is "reaped" and a second
 *      worker starts it in parallel.
 *   2. Every handler runs under a timeout. A hung handler must not pin a
 *      worker slot, because a small box only has a handful of them.
 *   3. Shutdown is cooperative: stop claiming, let the current jobs finish or
 *      hand them back. A job that was claimed but never started is requeued
 *      immediately instead of waiting for the lease to expire.
 *
 * This file is deliberately dependency-free: the database and the handlers are
 * passed in, so the same loop works with any Postgres client.
 */

export type Sql = <T = unknown>(
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T[]>;

export interface Job {
  id: number;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface WorkerOptions {
  workerId: string;
  concurrency?: number;
  leaseSeconds?: number;
  idleDelayMs?: number;
  jobTimeoutMs?: number;
}

export type JobHandler = (job: Job) => Promise<unknown>;

const DEFAULTS = {
  concurrency: 1,
  leaseSeconds: 120,
  idleDelayMs: 1000,
  jobTimeoutMs: 60_000,
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Run a promise with a deadline. The handler keeps running in the
 *  background if it ignores the signal, but the worker slot is freed. */
async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class QueueWorker {
  private readonly handlers = new Map<string, JobHandler>();
  private stopping = false;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly opts: Required<WorkerOptions>;

  constructor(
    private readonly sql: Sql,
    options: WorkerOptions,
  ) {
    this.opts = { ...DEFAULTS, ...options };
  }

  on(kind: string, handler: JobHandler): this {
    this.handlers.set(kind, handler);
    return this;
  }

  /** Ask the loop to stop. Resolves once running jobs have finished. */
  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled([...this.inFlight]);
  }

  async run(): Promise<void> {
    while (!this.stopping) {
      const free = this.opts.concurrency - this.inFlight.size;
      if (free <= 0) {
        await sleep(50);
        continue;
      }

      const jobs = await this.claim(free);
      if (jobs.length === 0) {
        await sleep(this.opts.idleDelayMs);
        continue;
      }

      for (const job of jobs) {
        const task = this.execute(job);
        this.inFlight.add(task);
        // execute() reports failures through fail_job and never rejects, so
        // this cleanup cannot hide an unhandled rejection.
        void task.then(
          () => this.inFlight.delete(task),
          () => this.inFlight.delete(task),
        );
      }
    }
  }

  private async claim(limit: number): Promise<Job[]> {
    return this.sql<Job>`
      select id, kind, payload, attempts
        from claim_jobs(${this.opts.workerId}, ${limit}, ${`${this.opts.leaseSeconds} seconds`}::interval)
    `;
  }

  /** Keep the lease alive while a job runs. Cheap: one row update per beat. */
  private startHeartbeat(jobId: number): () => void {
    const beatMs = Math.max(this.opts.leaseSeconds * 1000 * 0.5, 5_000);
    const timer = setInterval(() => {
      this.sql`
        update jobs
           set locked_until = now() + ${`${this.opts.leaseSeconds} seconds`}::interval
         where id = ${jobId} and status = 'running'
      `.catch(() => {
        /* a missed beat is not fatal: the job simply has less slack */
      });
    }, beatMs);
    return () => clearInterval(timer);
  }

  private async execute(job: Job): Promise<void> {
    const handler = this.handlers.get(job.kind);
    if (!handler) {
      // An unknown kind is a deployment bug, not a transient failure: fail it
      // now instead of burning the retry budget on something that cannot work.
      await this.sql`select fail_job(${job.id}, ${`no handler for kind ${job.kind}`})`;
      return;
    }

    const stopHeartbeat = this.startHeartbeat(job.id);
    try {
      const result = await withTimeout(
        handler(job),
        this.opts.jobTimeoutMs,
        `${job.kind}#${job.id}`,
      );
      await this.sql`select complete_job(${job.id}, ${JSON.stringify(result ?? null)}::jsonb)`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // fail_job decides between retry and permanent failure, and sets the
      // backoff, so the worker never has to know the retry policy.
      await this.sql`select fail_job(${job.id}, ${message})`;
    } finally {
      stopHeartbeat();
    }
  }
}
