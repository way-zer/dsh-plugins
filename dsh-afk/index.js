/**
 * dsh-afk — Host half.
 *
 * The Host keeps the live AFK state reported by the Web Client and turns
 * it into two behaviors:
 *
 *   - A compact, durable context message appended at `agent/pre-step` when the
 *     state changes. It is content-addressed: the latest `afk` message in the
 *     Session surface is compared with the current state, so a compaction that
 *     shadowed it or a plugin restart re-announces once instead of repeating
 *     every step. It deliberately does NOT use `systemPrompt.context`: that
 *     mechanism re-emits the whole runtime-context snapshot on every change,
 *     and the state is expected to change repeatedly during a session.
 *   - A tool guard that denies `ask_user_question` while the user is inactive,
 *     so an away user is never asked a question that only the 120 s timeout
 *     would settle.
 *
 * The Client half reports visibility, focus, and the main-view Session to
 * `/api/afk/report`. It does not report input activity: viewing intermediate
 * results must not reactivate an away user. Sessions with no client history
 * stay UNKNOWN, so CLI, IM, and subagent sessions keep their existing behavior.
 */

import { randomUUID } from "node:crypto";
import {
  createAfkState,
  isUserInputSource,
  renderAfkState,
  UNAVAILABLE_TEXT,
} from "./lib/state.js";

export const name = "afk";
export const inject = ["tools"];

const SOURCE_KIND = "afk-status";
// The first installed build wrote `afk`; keep recognizing it for deduplication
// so renaming the source does not inject one duplicate notice.
const LEGACY_SOURCE_KIND = "afk";
const ASK_TOOL = "ask_user_question";
const REPORT_PATH = "/api/afk/report";

function createAfkStateMessage(text) {
  return {
    role: "user",
    id: randomUUID(),
    content: [
      { type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` },
    ],
    source: {
      kind: SOURCE_KIND,
      form: "snapshot",
      sections: [{ name: "afk-state", text }],
    },
  };
}

function latestAfkText(session) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  for (let index = nodes.length - 1; index >= 0; index--) {
    const event = session.eventAt(nodes[index]);
    if (event?.type !== "user/message") continue;
    const source = event.data?.source;
    if (source?.kind !== SOURCE_KIND && source?.kind !== LEGACY_SOURCE_KIND) {
      continue;
    }
    const sections = source.sections;
    if (Array.isArray(sections) && typeof sections[0]?.text === "string") {
      return sections[0].text;
    }
    const content = event.data?.content;
    const text = Array.isArray(content)
      ? content.find((block) => block?.type === "text")?.text
      : undefined;
    return typeof text === "string" ? text : undefined;
  }
  return undefined;
}

export function apply(ctx, config = {}) {
  const state = createAfkState({
    activeWindowMs: config.activeWindowMs,
    tabTtlMs: config.tabTtlMs,
  });
  const denyAsk = config.denyAskWhenInactive !== false;
  const notified = new Set();

  // Report intake. The exact Fetch route is composed into the authenticated
  // /api carrier; a profile without a browser transport simply stays UNKNOWN.
  ctx.inject(["connection"], (connectionCtx) => {
    connectionCtx.effect(() =>
      connectionCtx.connection.fetch.register({
        path: REPORT_PATH,
        methods: ["POST"],
        requestBody: "buffered",
        async fetch(request) {
          let body;
          try {
            body = await request.json();
          } catch {
            return Response.json({ ok: false, error: "invalid-json" }, { status: 400 });
          }
          if (!state.report(body)) {
            return Response.json(
              { ok: false, error: "invalid-report" },
              { status: 400 },
            );
          }
          return Response.json({ ok: true });
        },
      }),
    );
  });

  // A user input (prompt, answer to a pending question, or retry) is the only
  // signal that starts the active window, even when the Client has not reported
  // yet or the Session runs through a non-browser transport.
  ctx.effect(() =>
    ctx.on("session/event", (session, event) => {
      if (event.type !== "user/message") return;
      if (isUserInputSource(event.data?.source)) state.noteUserMessage(session.id);
    }),
  );

  // The claim lands before the turn's first `agent/pre-step`; recording it here
  // means the request that admits the user message already sees ACTIVE.
  ctx.effect(() =>
    ctx.on("agent/inbox/claimed", ({ agent, message }) => {
      if (message?.role === "user" && isUserInputSource(message.source)) {
        state.noteUserMessage(agent.id);
      }
    }),
  );

  // Inject one compact AFK state context when the state differs from the latest
  // notice already on the Session surface. Skipping subagent sessions keeps
  // delegated work free of AFK state notices it cannot act on.
  ctx.effect(() =>
    ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
      // The user message admitted into this step may not have committed its
      // `session/event` yet. Count it before deciding the AFK state so
      // the first request of a turn never carries a stale INACTIVE notice.
      for (const message of messages ?? []) {
        if (message?.role === "user" && isUserInputSource(message.source)) {
          state.noteUserMessage(agent.id);
        }
      }
      const decision = await next();
      if (decision.kind === "reject" || signal.aborted) return decision;
      const header = agent.session?.header;
      if (header?.origin === "subagent" || (header?.delegationDepth ?? 0) > 0) {
        return decision;
      }
      const status = state.stateOf(agent.id);
      // A Session with no client history and no earlier notice has nothing to
      // say; skip the surface scan entirely for plain CLI and IM sessions.
      if (
        status.state === "unknown" &&
        !state.hasHistory(agent.id) &&
        !notified.has(agent.id)
      ) {
        return decision;
      }
      const latest = latestAfkText(agent.session);
      if (status.state === "unknown") {
        if (latest === undefined || latest === UNAVAILABLE_TEXT) return decision;
        notified.add(agent.id);
        return {
          ...decision,
          messages: [
            ...decision.messages,
            createAfkStateMessage(UNAVAILABLE_TEXT),
          ],
        };
      }
      const text = renderAfkState(status);
      if (latest === text) return decision;
      notified.add(agent.id);
      return {
        ...decision,
        messages: [...decision.messages, createAfkStateMessage(text)],
      };
    }),
  );

  // A hard gate, not just prompt guidance: while the user is away a question
  // would otherwise wait for the tool's default 120 s timeout and burn a step.
  ctx.effect(() =>
    ctx.tools.guard((exec) => {
      if (!denyAsk || exec.name !== ASK_TOOL) return undefined;
      const status = state.stateOf(exec.agent?.id);
      if (status.state !== "inactive") return undefined;
      return {
        reason: `ask_user_question is unavailable because the session is inactive (${status.reason}). Continue with reasonable assumptions, avoid irreversible actions that need confirmation, and make the final message self-contained with the key results.`,
        info: { name: "AFKInactive", code: "afk/inactive" },
      };
    }),
  );

  // Read-only self-check for the model and for verification.
  ctx.effect(() =>
    ctx.tools.register({
      name: "afk_status",
      description:
        "Report the user's AFK state for this session: active, inactive, or unknown. Call it only when you need to decide whether to ask the user something; otherwise rely on the AFK state notice in context.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            state: { type: "string", enum: ["active", "inactive", "unknown"] },
            reason: { type: "string" },
            lastInputMs: { type: "number" },
          },
          required: ["state", "reason"],
        },
        render(_args, value) {
          const parts = [`AFK state: ${value.state} (${value.reason}).`];
          if (value.tabs !== undefined) parts.push(`Tabs: ${value.tabs}.`);
          if (value.lastInputMs !== undefined) {
            parts.push(`Last input: ${Math.round(value.lastInputMs / 1000)}s ago.`);
          }
          return [{ type: "text", text: parts.join(" ") }];
        },
      },
      execute(_args, exec) {
        const status = state.stateOf(exec?.agent?.id);
        return {
          state: status.state,
          reason: status.reason,
          ...(status.lastInputMs === undefined
            ? {}
            : { lastInputMs: status.lastInputMs }),
        };
      },
    }),
  );
}
