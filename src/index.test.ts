import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import dateTailExtension, { DATE_SECTION, registerDateTail } from "./index.ts";
import { DATE_MESSAGE_TYPE, renderDateMessage } from "./date-message.ts";
import { DATE_TAIL_TZ_ENV } from "./time-zone.ts";
import { agentStart, customAgentStart, fakePi } from "./test-support.ts";

// 22:30 on 21 September in Los Angeles; 22 September in UTC and Tokyo.
const LATE_EVENING_IN_LOS_ANGELES = new Date("2026-09-22T05:30:00Z");
const LOS_ANGELES = { env: { [DATE_TAIL_TZ_ENV]: "America/Los_Angeles" }, processZone: "Asia/Tokyo", clock: () => LATE_EVENING_IN_LOS_ANGELES };

/** The content of the one message date-tail returned, or undefined when it returned none. */
const contentOf = (messages: unknown[]): unknown => (messages[0] as { content?: unknown } | undefined)?.content;

test("a prompt gets the day as a hidden date-tail message, and the system prompt is left alone", async () => {
  const { pi, emit } = fakePi();
  registerDateTail(pi, LOS_ANGELES);
  const event = agentStart();
  const result = await emit("before_agent_start", event);
  assert.deepEqual(result, [
    { customType: DATE_MESSAGE_TYPE, content: renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles"), display: false },
  ]);
  assert.deepEqual(event.systemPromptOptions.sections, {});
});

test("a run a custom message starts gets the day too, after that message (pi 1.2.0 and newer)", async () => {
  const { pi, emit } = fakePi();
  registerDateTail(pi, LOS_ANGELES);
  assert.equal(contentOf(await emit("before_agent_start", customAgentStart())), renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles"));
});

test("the zone is PI_DATE_TAIL_TZ when set, and the process's own zone when not (table)", async () => {
  const cases: Array<{ name: string; env: NodeJS.ProcessEnv; processZone: string | undefined; zone: string | undefined }> = [
    { name: "set", env: { [DATE_TAIL_TZ_ENV]: "America/Los_Angeles" }, processZone: "Asia/Tokyo", zone: "America/Los_Angeles" },
    { name: "unset", env: {}, processZone: "Asia/Tokyo", zone: "Asia/Tokyo" },
    { name: "empty", env: { [DATE_TAIL_TZ_ENV]: "" }, processZone: "Asia/Tokyo", zone: "Asia/Tokyo" },
    { name: "unset, and the process zone has no name", env: {}, processZone: undefined, zone: undefined },
  ];
  for (const testCase of cases) {
    const { pi, emit } = fakePi();
    registerDateTail(pi, { env: testCase.env, processZone: testCase.processZone, clock: () => LATE_EVENING_IN_LOS_ANGELES });
    assert.equal(contentOf(await emit("before_agent_start", agentStart())), renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, testCase.zone), testCase.name);
  }
});

test("an invalid PI_DATE_TAIL_TZ stops the load, naming the variable, before anything is registered", () => {
  const { pi, events } = fakePi();
  assert.throws(() => registerDateTail(pi, { ...LOS_ANGELES, env: { [DATE_TAIL_TZ_ENV]: "Mars/Olympus" } }), new RegExp(`${DATE_TAIL_TZ_ENV}.*Mars/Olympus`));
  assert.deepEqual(events(), []);
});

test("a later prompt re-renders, so a new day arrives without a restart", async () => {
  let now = LATE_EVENING_IN_LOS_ANGELES;
  const { pi, emit } = fakePi();
  registerDateTail(pi, { ...LOS_ANGELES, clock: () => now });
  const first = contentOf(await emit("before_agent_start", agentStart()));
  now = new Date("2026-09-23T18:00:00Z");
  const second = contentOf(await emit("before_agent_start", agentStart()));
  assert.match(String(first), /2026-09-21 \(Monday\)/);
  assert.match(String(second), /2026-09-23 \(Wednesday\)/);
});

test("a prompt whose branch already carries today's message adds nothing", async () => {
  const today = renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles");
  const branch = [{ type: "custom_message", id: "d1", parentId: null, timestamp: "t", customType: DATE_MESSAGE_TYPE, content: today, display: false }] as SessionEntry[];
  const { pi, emit } = fakePi();
  registerDateTail(pi, LOS_ANGELES);
  assert.deepEqual(await emit("before_agent_start", agentStart(), () => branch), []);
});

/** A session where today's message was sent with prompt u1, then a compaction kept only u2 and what follows. */
function compactedAway(today: string): SessionEntry[] {
  return [
    { type: "message", id: "u1", parentId: null, timestamp: "t", message: { role: "user", content: "first", timestamp: 1 } },
    { type: "custom_message", id: "d1", parentId: "u1", timestamp: "t", customType: DATE_MESSAGE_TYPE, content: today, display: false },
    { type: "message", id: "u2", parentId: "d1", timestamp: "t", message: { role: "user", content: "second", timestamp: 2 } },
    { type: "compaction", id: "c1", parentId: "u2", timestamp: "t", summary: "s", firstKeptEntryId: "u2", tokensBefore: 1 },
  ] as SessionEntry[];
}
const compacted = (reason: string) => ({ type: "session_compact", reason, fromExtension: false, willRetry: false });
/** A turn that ran a tool, so the run makes another model request; and one that answered, so the run is done. */
const toolTurn = { type: "turn_end", turnIndex: 0, toolResults: [{ role: "toolResult" }] };
const answerTurn = { type: "turn_end", turnIndex: 1, toolResults: [] };

test("a compaction between two turns of a run that summarized today's message queues it again, before the next model call", async () => {
  const today = renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles");
  const { pi, emit, sent } = fakePi();
  registerDateTail(pi, LOS_ANGELES);
  await emit("turn_end", toolTurn);
  await emit("session_compact", compacted("threshold"), () => compactedAway(today));
  assert.deepEqual(sent, [{ message: { customType: DATE_MESSAGE_TYPE, content: today, display: false }, options: { deliverAs: "steer" } }]);
});

test("a compaction that recovers from an overflow queues the date for the retry, even once the run has ended", async () => {
  const today = renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles");
  const { pi, emit, sent } = fakePi();
  registerDateTail(pi, LOS_ANGELES);
  await emit("turn_end", toolTurn);
  await emit("agent_end", { type: "agent_end" });
  await emit("session_compact", { ...compacted("overflow"), willRetry: true }, () => compactedAway(today));
  assert.deepEqual(sent, [{ message: { customType: DATE_MESSAGE_TYPE, content: today, display: false }, options: { deliverAs: "steer" } }]);
});

test("a compaction sends nothing where a steering message would start a turn of its own, or the date is still in view (table)", async () => {
  const today = renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles");
  const kept = [...compactedAway(today).slice(0, 3), { ...compactedAway(today)[3], firstKeptEntryId: "d1" }] as SessionEntry[];
  const overflow = { ...compacted("overflow"), willRetry: true };
  const cases: Array<[string, Array<[string, unknown]>, SessionEntry[], unknown?, boolean?]> = [
    ["after the run's final answer", [["turn_end", toolTurn], ["turn_end", answerTurn]], compactedAway(today)],
    ["before a prompt: the run ended", [["turn_end", toolTurn], ["agent_end", { type: "agent_end" }]], compactedAway(today)],
    ["a /compact with no run yet", [], compactedAway(today)],
    ["today's message was kept", [["turn_end", toolTurn]], kept],
    ["a date section owns the day", [["before_agent_start", agentStart({ [DATE_SECTION]: "Current date: 2026-09-21" })], ["turn_end", toolTurn]], compactedAway(today)],
    ["after turn_start: a virtual model compacting as it prepares the request is past the steering poll", [["turn_end", toolTurn], ["turn_start", { type: "turn_start" }]], compactedAway(today)],
    ["the user's own messages are queued: ours would wait for a turn after the answer", [["turn_end", toolTurn]], compactedAway(today), undefined, true],
    ["willRetry with no run behind it: a resumed session's prompt brings the date", [], compactedAway(today), overflow],
    ["willRetry once the run has settled: the prompt that follows brings the date", [["agent_end", { type: "agent_end" }], ["agent_settled", { type: "agent_settled" }]], compactedAway(today), overflow],
  ];
  for (const [name, before, branch, event = compacted("threshold"), pending = false] of cases) {
    const fake = fakePi();
    registerDateTail(fake.pi, LOS_ANGELES);
    for (const [name, payload] of before) await fake.emit(name, payload);
    await fake.emit("session_compact", event, () => branch, pending);
    assert.deepEqual(fake.sent, [], name);
  }
});

test("a compaction never fails over the date: a sendMessage that throws sends nothing and throws nothing", async () => {
  const today = renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles");
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = { on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler), sendMessage: () => { throw new Error("closed"); } };
  registerDateTail(pi as never, LOS_ANGELES);
  handlers.get("turn_end")!(toolTurn, {});
  const ctx = { sessionManager: { getBranch: () => compactedAway(today) }, hasPendingMessages: () => false };
  assert.doesNotThrow(() => handlers.get("session_compact")!(compacted("threshold"), ctx));
});

test("a date section already in the system prompt wins: no message, and the section is untouched", async () => {
  const { pi, emit } = fakePi();
  registerDateTail(pi, LOS_ANGELES);
  const event = agentStart({ [DATE_SECTION]: "Current date: set elsewhere" });
  assert.deepEqual(await emit("before_agent_start", event), []);
  assert.deepEqual(event.systemPromptOptions.sections, { [DATE_SECTION]: "Current date: set elsewhere" });
});

test("a date section counts only when its extension's handler ran first, as pi runs them in load order (table)", async () => {
  const setDateSection = (event: unknown) => {
    (event as ReturnType<typeof agentStart>).systemPromptOptions.sections[DATE_SECTION] = "Current date: set elsewhere";
    return undefined;
  };
  const cases: Array<{ name: string; otherFirst: boolean; messages: number }> = [
    { name: "the other extension loads first: date-tail sees its section and adds nothing", otherFirst: true, messages: 0 },
    { name: "the other extension loads later: date-tail cannot see it, and the model gets both", otherFirst: false, messages: 1 },
  ];
  for (const testCase of cases) {
    const { pi, emit } = fakePi();
    if (testCase.otherFirst) pi.on("before_agent_start", setDateSection);
    registerDateTail(pi, LOS_ANGELES);
    if (!testCase.otherFirst) pi.on("before_agent_start", setDateSection);
    const event = agentStart();
    assert.equal((await emit("before_agent_start", event)).length, testCase.messages, testCase.name);
    assert.equal(event.systemPromptOptions.sections[DATE_SECTION], "Current date: set elsewhere", testCase.name);
  }
});

test("an options object without a sections map still gets the date", async () => {
  const { pi, emit } = fakePi();
  registerDateTail(pi, LOS_ANGELES);
  const event = { ...agentStart(), systemPromptOptions: {} };
  assert.match(String(contentOf(await emit("before_agent_start", event))), /^Current date: 2026-09-21/);
});

test("an event without systemPromptOptions still gets the date, and never throws", async () => {
  const { pi, emit } = fakePi();
  registerDateTail(pi, LOS_ANGELES);
  const event = { ...agentStart(), systemPromptOptions: undefined };
  assert.match(String(contentOf(await emit("before_agent_start", event))), /^Current date: 2026-09-21/);
});

test("a clock that throws or answers an invalid Date never fails the prompt: no message is added (table)", async () => {
  const clocks: Array<{ name: string; clock: () => Date }> = [
    { name: "throws", clock: () => { throw new Error("no clock"); } },
    { name: "an invalid Date", clock: () => new Date(Number.NaN) },
  ];
  for (const testCase of clocks) {
    const { pi, emit } = fakePi();
    registerDateTail(pi, { ...LOS_ANGELES, clock: testCase.clock });
    assert.deepEqual(await emit("before_agent_start", agentStart()), [], testCase.name);
  }
});

test("a branch that cannot be read never fails the prompt: the message is added (a repeat only appends)", async () => {
  const { pi, emit } = fakePi();
  registerDateTail(pi, LOS_ANGELES);
  const result = await emit("before_agent_start", agentStart(), () => { throw new Error("store gone"); });
  assert.equal(contentOf(result), renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles"));
});

test("the default export is the factory pi calls: it registers on the real clock and environment", async () => {
  const { pi, emit, events } = fakePi();
  dateTailExtension(pi);
  assert.deepEqual(events(), ["before_agent_start", "turn_start", "turn_end", "agent_end", "agent_settled", "session_compact"]);
  assert.match(String(contentOf(await emit("before_agent_start", agentStart()))), /^Current date: \d{4}-\d\d-\d\d \(\w+day\), your calendar day in /);
});

test("an unverified pi is announced once, not once per prompt, and the date still works", async () => {
  const said: string[] = [];
  const { pi, emit } = fakePi();
  registerDateTail(pi, { ...LOS_ANGELES, version: "9.0.0", notify: (message) => said.push(message) });
  assert.equal(contentOf(await emit("before_agent_start", agentStart())), renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles"));
  await emit("before_agent_start", agentStart());
  assert.equal(said.length, 1, said.join("\n"));
  assert.match(said[0], /pi 9\.0\.0 has not been verified/);
});

test("a verified pi says nothing at all", async () => {
  const said: string[] = [];
  const { pi, emit } = fakePi();
  registerDateTail(pi, { ...LOS_ANGELES, version: "1.5.0", notify: (message) => said.push(message) });
  await emit("before_agent_start", agentStart());
  assert.deepEqual(said, []);
});

test("a pi whose getBranch moved still gets the date, with one warning naming the internal", async () => {
  const said: string[] = [];
  let handler: ((event: unknown, ctx: unknown) => unknown) | undefined;
  const pi = { on: (event: string, h: (event: unknown, ctx: unknown) => unknown) => { if (event === "before_agent_start") handler = h; return () => {}; } };
  registerDateTail(pi as unknown as Parameters<typeof registerDateTail>[0], { ...LOS_ANGELES, version: "1.5.0", notify: (message) => said.push(message) });
  // A context whose sessionManager has no getBranch, as a pi that renamed it would provide.
  const result = (await handler!(agentStart(), { sessionManager: {} })) as { message?: unknown } | undefined;
  assert.equal((result?.message as { content?: unknown } | undefined)?.content, renderDateMessage(LATE_EVENING_IN_LOS_ANGELES, "America/Los_Angeles"), "the date survives a moved internal");
  assert.equal(said.length, 1, said.join("\n"));
  assert.match(said[0], /getBranch/);
});
