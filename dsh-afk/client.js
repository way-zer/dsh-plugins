/**
 * dsh-afk — Client half.
 *
 * One headless module per page: it reports which Session the main view retains
 * and whether the page is visible and focused. It deliberately tracks no input
 * activity: viewing intermediate results must not reactivate an away user.
 * Only the Host's durable user-input events start the active window.
 */

window.__ModuleLoader__.load({
  id: "dsh-afk",
  factory() {
    const REPORT_PATH = "/api/afk/report";
    const HEARTBEAT_MS = 15_000;

    function newTabId() {
      try {
        return crypto.randomUUID();
      } catch {
        return `tab-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      }
    }

    return {
      inject: ["sessions"],
      apply(ctx) {
        const tabId = newTabId();
        let disposed = false;

        const mainView = () => {
          const rows = ctx.sessions?.list?.getSnapshot?.()?.byId;
          if (rows === undefined || rows === null) return null;
          for (const row of Object.values(rows)) {
            if ((row?.retainedBy?.mainView ?? 0) > 0) return row.id ?? null;
          }
          return null;
        };

        const send = (visibleOverride) => {
          if (disposed) return;
          const body = JSON.stringify({
            tabId,
            sessionId: mainView(),
            visible:
              visibleOverride ?? document.visibilityState === "visible",
            focused: document.hasFocus(),
          });
          try {
            void fetch(REPORT_PATH, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
              credentials: "same-origin",
              keepalive: true,
            }).catch(() => {});
          } catch {
            // A report is best-effort; the next heartbeat retries it.
          }
        };

        ctx.effect(() => {
          const onVisibility = () => send();
          const onFocus = () => send();
          const onBlur = () => send();
          const onPageHide = () => send(false);

          document.addEventListener("visibilitychange", onVisibility);
          window.addEventListener("focus", onFocus);
          window.addEventListener("blur", onBlur);
          window.addEventListener("pagehide", onPageHide);

          const unsubscribe = ctx.sessions.list.subscribe(() => send());
          const timer = setInterval(() => send(), HEARTBEAT_MS);

          send();

          return () => {
            disposed = true;
            document.removeEventListener("visibilitychange", onVisibility);
            window.removeEventListener("focus", onFocus);
            window.removeEventListener("blur", onBlur);
            window.removeEventListener("pagehide", onPageHide);
            unsubscribe();
            clearInterval(timer);
          };
        });
      },
    };
  },
});
