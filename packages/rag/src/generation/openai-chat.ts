import { APIError } from "openai";
import { GenerationIncompleteError, type GenerationResult } from "@rag/core";
import {
  answerWithFilterNotice,
  assertStreamFinished,
  withContentFilterNotice,
  withTruncationNotice,
  type GeneratorOptions,
} from "./generator-shared.js";

/**
 * Response handling shared by the two chat-completions generators
 * (`AzureOpenAIGenerator`, `OpenAIGenerator`). Both call the same `openai` SDK
 * method and get the same response, chunk and error shapes back, so finish
 * reasons, the prompt-filter error and empty answers are read in one place.
 */

/** The parts of a chat completion read here; the SDK's type is assignable. */
interface ChatResponse {
  choices: Array<{
    message: { content: string | null };
    finish_reason: string | null;
  }>;
}

/** The parts of a streamed chunk read here. */
interface ChatChunk {
  choices: Array<{
    delta?: { content?: string | null };
    finish_reason?: string | null;
  }>;
}

type StopCallbacks = Pick<
  GeneratorOptions,
  "onTruncated" | "onContentFiltered"
>;

/** Fixed text: names no content and carries nothing from the provider. */
const EMPTY_ANSWER =
  "the provider reported a finished answer but returned no answer text";

/**
 * The provider's content filter rejected the request. Azure OpenAI answers a
 * filtered PROMPT with HTTP 400 and `error.code === "content_filter"` (the SDK
 * throws `BadRequestError`, `code` copied from the body's `error` object);
 * OpenAI uses the same shape for some moderation blocks. Mid-stream the SDK
 * throws a status-less `APIError` built from the SSE `error` payload, so an
 * undefined status is accepted too. Only the code is read, never the message.
 */
export function isContentFilterError(err: unknown): boolean {
  return (
    err instanceof APIError &&
    err.code === "content_filter" &&
    (err.status === 400 || err.status === undefined)
  );
}

/**
 * `answer()` for a chat-completions generator. A filtered prompt returns the
 * notice alone. A choice that stopped normally with no text, or no choice at
 * all, throws: an empty string would read as a complete (blank) answer.
 */
export async function chatAnswer(
  create: () => Promise<ChatResponse>,
  cb: StopCallbacks,
): Promise<GenerationResult> {
  let response: ChatResponse;
  try {
    response = await create();
  } catch (err) {
    if (!isContentFilterError(err)) throw err;
    return { answer: answerWithFilterNotice("", true, cb.onContentFiltered) };
  }
  const choice = response.choices[0];
  const content = choice?.message.content ?? "";
  switch (choice?.finish_reason) {
    case "content_filter":
      return {
        answer: answerWithFilterNotice(content, true, cb.onContentFiltered),
      };
    case "length":
      return { answer: withTruncationNotice(content, true, cb.onTruncated) };
    default:
      if (content.trim() === "")
        throw new GenerationIncompleteError(EMPTY_ANSWER);
      return { answer: content };
  }
}

/**
 * `answerStream()` for a chat-completions generator. The filter error can
 * arrive at create time or while iterating; either way the notice is yielded
 * once (alone if no text came first) and the stream ends normally. Any other
 * error propagates unchanged.
 */
export async function* chatAnswerStream(
  create: () => Promise<AsyncIterable<ChatChunk>>,
  cb: StopCallbacks,
): AsyncIterable<string> {
  let yielded = false;
  /** Non-whitespace text seen; the same emptiness test `chatAnswer` applies. */
  let hasText = false;
  let finished = false;
  let truncated = false;
  let filtered = false;
  try {
    const stream = await create();
    for await (const chunk of stream) {
      const text = chunk.choices[0]?.delta?.content;
      if (text) {
        yielded = true;
        if (text.trim() !== "") hasText = true;
        yield text;
      }
      const finishReason = chunk.choices[0]?.finish_reason;
      if (finishReason) finished = true;
      if (finishReason === "length") truncated = true;
      // Azure's content filter can stop an answer mid-stream.
      if (finishReason === "content_filter") filtered = true;
    }
  } catch (err) {
    if (!isContentFilterError(err)) throw err;
    yield filterNotice(yielded, cb);
    return;
  }
  assertStreamFinished(finished);
  if (truncated) yield withTruncationNotice("", true, cb.onTruncated);
  if (filtered) yield filterNotice(yielded || truncated, cb);
  if (!hasText && !truncated && !filtered) {
    throw new GenerationIncompleteError(EMPTY_ANSWER);
  }
}

function filterNotice(yielded: boolean, cb: StopCallbacks): string {
  return yielded
    ? withContentFilterNotice("", true, cb.onContentFiltered)
    : answerWithFilterNotice("", true, cb.onContentFiltered);
}
