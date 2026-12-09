/**
 * A fake OpenAI-compatible chat model on loopback: answers each completion request "ok" (or, when one is queued, a
 * bash tool call) and keeps its body.
 * Anything else (a port scanner probing loopback, say) gets a 404 and is not recorded, so it can neither count as
 * a model request nor be inspected as one.
 */
import * as http from "node:http";

export const PROVIDER = "example-provider";
export const MODEL = "example-model";
/** The one route the fake answers: the base URL's `/v1` plus the chat completions path. */
export const COMPLETIONS_PATH = "/v1/chat/completions";

export interface FakeModel {
  server: http.Server;
  port: number;
  /** The parsed body of every request, oldest first. */
  requests: { messages?: { role?: string }[]; tools?: unknown[] }[];
  /** Answers the next request with a bash call of `command`, reporting `promptTokens` of context used. */
  queueBashCall(command: string, promptTokens: number): void;
  /** Answers the next request "ok", reporting `promptTokens` of context used. */
  queueFullContextAnswer(promptTokens: number): void;
  /** Answers the next request with the 400 a provider sends when the context is too long. */
  queueOverflow(): void;
}

type Answer = { content: string; promptTokens?: number } | { command: string; promptTokens: number } | { overflow: true };
// An OpenAI-compatible context-length error, in the words pi recognizes as an overflow.
const OVERFLOW = { error: { message: "Requested token count exceeds the model's maximum context length of 131072 tokens", type: "invalid_request_error", code: "context_length_exceeded" } };

function streamAnswer(res: http.ServerResponse, answer: Answer): void {
  if ("overflow" in answer) {
    res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify(OVERFLOW));
    return;
  }
  const chunk = (fields: object) => `data: ${JSON.stringify({ id: "smoke", object: "chat.completion.chunk", model: MODEL, ...fields })}\n\n`;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if ("content" in answer) {
    res.write(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: answer.content }, finish_reason: null }] }));
    const prompt = answer.promptTokens ?? 100;
    res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: prompt, completion_tokens: 1, total_tokens: prompt + 1 } }));
  } else {
    const call = { index: 0, id: "call_smoke", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: answer.command }) } };
    res.write(chunk({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] }));
    const usage = { prompt_tokens: answer.promptTokens, completion_tokens: 1, total_tokens: answer.promptTokens + 1 };
    res.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage }));
  }
  res.end("data: [DONE]\n\n");
}

export function startFakeModel(): Promise<FakeModel> {
  const requests: FakeModel["requests"] = [];
  const queued: Answer[] = [];
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== COMPLETIONS_PATH) {
      req.resume();
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      try {
        requests.push(JSON.parse(body) as FakeModel["requests"][number]);
      } catch {
        requests.push({}); // recorded anyway, so a malformed request still counts and fails the check that reads it
      }
      // A compaction's summary request (no tools) is always answered "ok": the queue is for the conversation's own.
      const conversation = (requests.at(-1)?.tools?.length ?? 0) > 0;
      streamAnswer(res, (conversation ? queued.shift() : undefined) ?? { content: "ok" });
    });
  });
  return new Promise((resolve) => {
    const queueBashCall = (command: string, promptTokens: number) => { queued.push({ command, promptTokens }); };
    const queueFullContextAnswer = (promptTokens: number) => { queued.push({ content: "ok", promptTokens }); };
    const queueOverflow = () => { queued.push({ overflow: true }); };
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, requests, queueBashCall, queueFullContextAnswer, queueOverflow }));
  });
}
