import { pino } from 'pino';
import { config } from '../config';

export const logger = pino({
  level: config.LOG_LEVEL,
  transport: {
    target: 'pino-pretty',
    options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
  },
});

export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Random integer in [min, max]. */
export const jitter = (min: number, max: number): number => Math.floor(min + Math.random() * (max - min + 1));

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  retryIf?: (err: unknown) => boolean;
}

/** Runs fn with exponential backoff, logging every failed attempt. Rethrows the last error. */
export async function withRetry<T>(label: string, fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const { attempts = 3, baseDelayMs = 1000, retryIf = () => true } = opts;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= attempts || !retryIf(err)) throw err;
      const delay = baseDelayMs * 2 ** (attempt - 1) + jitter(0, 250);
      logger.warn({ attempt, delay, err: errMsg(err) }, `${label} failed, retrying`);
      await sleep(delay);
    }
  }
}
