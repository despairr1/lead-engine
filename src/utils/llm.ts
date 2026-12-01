import OpenAI from 'openai';
import { config } from '../config';
import { errMsg } from './logger';

/** The SDK retries connection errors, 408/429 and 5xx with backoff on its own. */
export const llmClient = () => new OpenAI({ baseURL: config.LLM_BASE_URL, apiKey: config.LLM_API_KEY, timeout: 120_000, maxRetries: 3 });

/** Errors that will hit every lead the same way, so a stage stops instead of churning. */
export const isFatalLlmError = (err: unknown) =>
  err instanceof OpenAI.APIConnectionError || err instanceof OpenAI.AuthenticationError || err instanceof OpenAI.NotFoundError || err instanceof OpenAI.PermissionDeniedError;

export const llmUnavailable = (err: unknown) => new Error(`the AI is not running at ${config.LLM_BASE_URL} (model ${config.LLM_MODEL}): ${errMsg(err)}`);

/** One cheap request so a stage fails at the start, not after an hour of browsing, when Ollama is off. */
export async function requireLlm(): Promise<void> {
  try {
    await llmClient().models.list();
  } catch (err) {
    throw llmUnavailable(err);
  }
}
