import test from "node:test";
import assert from "node:assert/strict";

import {
  createAfkState,
  isUserInputSource,
  renderAfkState,
  UNAVAILABLE_TEXT,
} from "../lib/state.js";

const T0 = 1_700_000_000_000;

function makeState() {
  return createAfkState({ activeWindowMs: 120_000, tabTtlMs: 90_000 });
}

function visibleReport(state, sessionId, at, tabId = "t1") {
  state.report({ tabId, sessionId, visible: true, focused: true }, at);
}

test("viewing the page alone does not make a session active", () => {
  const state = makeState();
  visibleReport(state, "s1", T0);
  const status = state.stateOf("s1", T0 + 1_000);
  assert.equal(status.state, "inactive");
  assert.equal(status.reason, "idle");
});

test("a user message activates for two minutes", () => {
  const state = makeState();
  state.noteUserMessage("s1", T0);
  visibleReport(state, "s1", T0);
  assert.equal(state.stateOf("s1", T0 + 10_000).state, "active");
  assert.equal(state.stateOf("s1", T0 + 119_000).state, "active");
  visibleReport(state, "s1", T0 + 130_000);
  const status = state.stateOf("s1", T0 + 130_000);
  assert.equal(status.state, "inactive");
  assert.equal(status.reason, "idle");
});

test("looking at intermediate results after the window does not reactivate", () => {
  const state = makeState();
  state.noteUserMessage("s1", T0);
  visibleReport(state, "s1", T0);
  // The user switched away and looks back without sending input.
  visibleReport(state, "s1", T0 + 130_000);
  const status = state.stateOf("s1", T0 + 130_001);
  assert.equal(status.state, "inactive");
  assert.equal(status.reason, "idle");
});

test("switching away after a user message stays active inside the window", () => {
  const state = makeState();
  state.noteUserMessage("s1", T0);
  visibleReport(state, "s1", T0);
  visibleReport(state, "s2", T0 + 5_000);
  assert.equal(state.stateOf("s1", T0 + 10_000).state, "active");
  const stale = state.stateOf("s1", T0 + 130_000);
  assert.equal(stale.state, "inactive");
  assert.equal(stale.reason, "not-in-view");
});

test("a hidden page with a recent user message stays active", () => {
  const state = makeState();
  state.noteUserMessage("s1", T0);
  state.report(
    { tabId: "t1", sessionId: "s1", visible: false, focused: false },
    T0 + 1_000,
  );
  assert.equal(state.stateOf("s1", T0 + 10_000).state, "active");
  state.report(
    { tabId: "t1", sessionId: "s1", visible: false, focused: false },
    T0 + 130_000,
  );
  const status = state.stateOf("s1", T0 + 130_000);
  assert.equal(status.state, "inactive");
  assert.equal(status.reason, "hidden");
});

test("a closed page with a recent user message stays active inside the window", () => {
  const state = makeState();
  state.noteUserMessage("s1", T0);
  visibleReport(state, "s1", T0);
  assert.equal(state.stateOf("s1", T0 + 100_000).state, "active");
  const stale = state.stateOf("s1", T0 + 130_000);
  assert.equal(stale.state, "inactive");
  assert.equal(stale.reason, "not-in-view");
});

test("a user message without a client is active then unknown", () => {
  const state = makeState();
  state.noteUserMessage("s1", T0);
  const active = state.stateOf("s1", T0 + 10_000);
  assert.equal(active.state, "active");
  assert.equal(active.reason, "recent-input");
  assert.equal(state.stateOf("s1", T0 + 130_000).state, "unknown");
});

test("a session with no client history is unknown", () => {
  const state = makeState();
  const status = state.stateOf("s1", T0);
  assert.equal(status.state, "unknown");
  assert.equal(status.reason, "no-client");
});

test("multiple tabs are aggregated", () => {
  const state = makeState();
  state.noteUserMessage("s1", T0);
  visibleReport(state, "s1", T0, "t1");
  visibleReport(state, "s1", T0, "t2");
  const status = state.stateOf("s1", T0 + 1_000);
  assert.equal(status.state, "active");
  assert.equal(status.tabs, 2);
});

test("active asks for short status updates around long work, not questions", () => {
  const active = renderAfkState({ state: "active", reason: "recent-input" });
  assert.match(active, /ACTIVE/);
  assert.doesNotMatch(active, /\bask\b/i);
  assert.match(active, /long-running operation/);
  assert.match(active, /brief message/);
  assert.match(active, /run_in_background/);
  assert.match(active, /interject/);
  assert.match(active, /short status updates/);
});

test("inactive text is stable across view reasons", () => {
  const idle = renderAfkState({ state: "inactive", reason: "idle" });
  const hidden = renderAfkState({ state: "inactive", reason: "hidden" });
  const away = renderAfkState({ state: "inactive", reason: "not-in-view" });
  assert.equal(idle, hidden);
  assert.equal(idle, away);
  assert.match(idle, /INACTIVE/);
  assert.match(idle, /ask_user_question is unavailable/);
  assert.match(idle, /progress messages/);
  assert.match(idle, /self-contained/);
  assert.match(idle, /key results/);
  assert.equal(
    renderAfkState({ state: "unknown", reason: "no-client" }),
    UNAVAILABLE_TEXT,
  );
});

test("only durable user inputs start the active window", () => {
  assert.equal(isUserInputSource({ kind: "user" }), true);
  assert.equal(isUserInputSource({ kind: "user-question-reply" }), true);
  assert.equal(isUserInputSource({ kind: "retry" }), true);
  assert.equal(isUserInputSource({ kind: "time-context" }), false);
  assert.equal(isUserInputSource({ kind: "runtime-context" }), false);
  assert.equal(isUserInputSource(undefined), false);
});
