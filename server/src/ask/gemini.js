import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
/** Tried in this order when the chosen model is overloaded or gone. */
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const ANSWER_TIMEOUT = 25_000;

export class GeminiError extends Error {
  constructor(status, message, retryAfter = 0) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export const hasGemini = () => Boolean(env.GEMINI_API_KEY);

export async function callGemini(model, method, body, timeout) {
  let response;
  try {
    response = await fetch(`${BASE}/${model}:${method}`, {
      method: 'POST',
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    if (response.ok) return await response.json();
  } catch (error) {
    throw new GeminiError(error.name === 'TimeoutError' ? 504 : 502, error.name === 'TimeoutError' ? 'Gemini took too long to answer.' : 'Gemini could not be reached.');
  }
  const { error } = await response.json().catch(() => ({}));
  const wait = error?.details?.find((detail) => detail.retryDelay)?.retryDelay;
  throw new GeminiError(response.status, error?.message ?? `Gemini answered with status ${response.status}.`, Number.parseFloat(wait) || 0);
}

/** Asks for an answer in the shape of `schema`; moves on to the next model when one is busy. */
export async function generateJson({ system, prompt, schema, maxTokens = 1500 }) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.1, maxOutputTokens: maxTokens, responseMimeType: 'application/json', responseJsonSchema: schema },
  };
  let failure;
  for (const model of new Set([env.GEMINI_MODEL, ...FALLBACK_MODELS])) {
    try {
      const result = await callGemini(model, 'generateContent', body, ANSWER_TIMEOUT);
      const text = (result.candidates?.[0]?.content?.parts ?? []).filter((part) => !part.thought).map((part) => part.text ?? '').join('');
      return { model, value: JSON.parse(text) };
    } catch (error) {
      failure = error instanceof GeminiError ? error : new GeminiError(502, 'Gemini sent an answer that could not be read.');
      logger.warn(`[Ask] ${model}: ${failure.status} ${failure.message.split('\n')[0]}`);
      // A wrong key or a refused request will not get better with another model.
      if ([400, 401, 403].includes(failure.status)) break;
    }
  }
  throw failure;
}
