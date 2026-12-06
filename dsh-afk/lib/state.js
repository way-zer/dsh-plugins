/**
 * Pure AFK state machine for dsh-afk.
 *
 * A Session is ACTIVE only from a user input (a user message, an answer, or a
 * retry) within the active window. Merely viewing the page does not reactivate
 * it: a user who glances at intermediate results while away stays INACTIVE. A
 * Session a browser has reported becomes INACTIVE once that window expires;
 * one with no client history is UNKNOWN, so CLI, IM, and subagent sessions keep
 * their behavior.
 */

export const DEFAULT_ACTIVE_WINDOW_MS = 120_000;
export const DEFAULT_TAB_TTL_MS = 90_000;

export const UNAVAILABLE_TEXT = [
  "AFK state: UNAVAILABLE — no live client reports this session; behave normally.",
  "This notice supersedes earlier AFK state notices.",
].join("\n");

const ACTIVE_TEXT = [
  "AFK state: ACTIVE — the user sent input to this session within the last 2 minutes.",
  "Stay interactive: avoid long uninterrupted operations. Before a long-running operation, send a brief message explaining what you are about to do; after it, briefly state the outcome. Prefer background mode for long-running commands (for example bash with run_in_background: true): its completion notifies you, and the user can interject while it runs. Keep the user oriented with short status updates.",
  "This notice supersedes earlier AFK state notices.",
].join("\n");

// The reason (idle / hidden / not-in-view) is diagnostic only. Keeping the
// model-facing text identical avoids a fresh notice every time the page moves
// between visible and hidden while the user stays away.
const INACTIVE_TEXT = [
  "AFK state: INACTIVE — no user input within the last 2 minutes.",
  "Do not ask questions: ask_user_question is unavailable while inactive. Continue with reasonable assumptions and avoid irreversible actions that need confirmation. Brief progress messages are fine, but assume the user may not read them: make the final message self-contained, with the key results, what changed, what remains uncertain, and what the user should check.",
  "This notice supersedes earlier AFK state notices.",
].join("\n");

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Render the model-facing AFK state text for one status.
 * @param {{ state: "active" | "inactive" | "unknown"; reason: string }} status
 * @returns {string}
 */
export function renderAfkState(status) {
  if (status.state === "active") return ACTIVE_TEXT;
  if (status.state === "inactive") return INACTIVE_TEXT;
  return UNAVAILABLE_TEXT;
}

/**
 * Whether one message source is a user input that starts the active window.
 * Injected context carries its own producer kind and must not reactivate.
 * @param {{ kind?: string } | undefined} source
 * @returns {boolean}
 */
export function isUserInputSource(source) {
  const kind = source?.kind;
  return kind === "user" || kind === "user-question-reply" || kind === "retry";
}

/**
 * Create one in-memory AFK state store.
 * @param {{ activeWindowMs?: number; tabTtlMs?: number }} [options]
 */
export function createAfkState(options = {}) {
  const activeWindowMs = positive(options.activeWindowMs, DEFAULT_ACTIVE_WINDOW_MS);
  const tabTtlMs = positive(options.tabTtlMs, DEFAULT_TAB_TTL_MS);
  const reports = new Map();
  const seen = new Set();
  const lastUserAt = new Map();

  function prune(now) {
    const cutoff = now - Math.max(tabTtlMs * 2, 60_000);
    for (const [tabId, entry] of reports) if (entry.at < cutoff) reports.delete(tabId);
  }

  /**
   * Accept one Client report. The report only says which Session the main view
   * shows and whether the page is visible/focused; it never reactivates the
   * Session by itself.
   * @param {object} input
   * @param {number} [now]
   * @returns {boolean} whether the report was accepted
   */
  function report(input, now = Date.now()) {
    const tabId =
      typeof input?.tabId === "string" && input.tabId !== "" ? input.tabId : undefined;
    if (tabId === undefined) return false;
    const sessionId =
      typeof input.sessionId === "string" && input.sessionId !== ""
        ? input.sessionId
        : null;
    reports.set(tabId, {
      sessionId,
      visible: input.visible === true,
      focused: input.focused === true,
      at: now,
    });
    if (sessionId !== null) seen.add(sessionId);
    prune(now);
    return true;
  }

  /**
   * Record one user input: a prompt, an answer to a pending question, or a
   * retry. This is the only signal that starts the active window.
   */
  function noteUserMessage(sessionId, now = Date.now()) {
    if (typeof sessionId === "string" && sessionId !== "") lastUserAt.set(sessionId, now);
  }

  function liveTabs(now) {
    const tabs = [];
    for (const [tabId, entry] of reports) {
      if (now - entry.at <= tabTtlMs) tabs.push({ tabId, ...entry });
    }
    return tabs;
  }

  /**
   * Resolve the current status for one Session.
   * @param {string} sessionId
   * @param {number} [now]
   * @returns {{ state: "active" | "inactive" | "unknown"; reason: string; lastInputMs?: number; tabs?: number }}
   */
  function stateOf(sessionId, now = Date.now()) {
    if (typeof sessionId !== "string" || sessionId === "") {
      return { state: "unknown", reason: "no-session" };
    }
    const tabs = liveTabs(now);
    const mine = tabs.filter((tab) => tab.sessionId === sessionId);
    const lastUser = lastUserAt.get(sessionId);
    if (lastUser !== undefined && now - lastUser <= activeWindowMs) {
      return {
        state: "active",
        reason: "recent-input",
        lastInputMs: now - lastUser,
        tabs: mine.length,
      };
    }
    // No recent user input. Viewing, hiding, or closing the page only changes
    // the diagnostic reason; none of them reactivates the Session.
    if (mine.length > 0) {
      const visible = mine.find((tab) => tab.visible);
      return {
        state: "inactive",
        reason: visible === undefined ? "hidden" : "idle",
        tabs: mine.length,
      };
    }
    if (seen.has(sessionId)) {
      return { state: "inactive", reason: "not-in-view", tabs: 0 };
    }
    return { state: "unknown", reason: "no-client" };
  }

  /** Whether any client ever reported this Session. */
  function hasHistory(sessionId) {
    return seen.has(sessionId);
  }

  return { report, noteUserMessage, stateOf, hasHistory, liveTabs, prune };
}
