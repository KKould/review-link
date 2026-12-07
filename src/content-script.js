(() => {
  const PR_PATH = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/([^/]*))?/;
  const BADGE_PEOPLE = 3;
  const Settings = globalThis.ReviewLinkSettings;
  const { uniqueLabels, isFocusFile, shareOf, viewedStats } = globalThis.ReviewLinkView;
  let settings = Settings.normalize();
  let t = Settings.translator(settings.languageId);

  const state = {
    prKey: null,
    pr: null,
    data: null,
    error: null,
    loading: false,
    focus: null,
    collapsed: false,
    position: null, // { left, top } in viewport pixels once the user drags the panel
    size: null, // { width, height } once the user resizes the panel
    hashes: new Map(),
    labels: new Map(), // path -> { dir, name }, shortest suffix that is unique in this PR
    viewed: new Map(), // path -> GitHub "Viewed" checkbox state, last seen in the page
    requested: new Set(), // logins with a pending review request on this PR
    requesting: new Set(), // logins whose review request is in flight
    requestError: null, // last failed review request, shown above the Top 5
    activePath: null,
    jumpToken: 0,
    jumpPath: null,
    stickyOffset: 116, // bottom of GitHub's sticky bars, measured on each jump
    pendingViewed: null, // { path, viewed, until }: tick this file once GitHub renders it
    animating: false,
    interacting: false, // dragging or resizing: renders wait until the pointer is released
    renderDeferred: false,
  };
  const dom = {};
  // GitHub anchors each file as #diff-<sha256(path)>.
  const FILE_ID = /^diff-[0-9a-f]{64}$/;
  const MIN_WIDTH = 280;
  const MIN_HEIGHT = 220;

  init();

  async function init() {
    const stored = await chrome.storage.local.get(["panelCollapsed", "panelPosition", "panelSize"]);
    state.collapsed = Boolean(stored.panelCollapsed);
    state.position = validPosition(stored.panelPosition);
    state.size = validSize(stored.panelSize);
    window.addEventListener("resize", throttleFrame(applyPosition));
    applySettings(await Settings.load());
    chrome.storage.onChanged.addListener(async (changes, area) => {
      if (area === "sync" && (changes.themeId || changes.languageId)) {
        applySettings(await Settings.load());
        render();
        clearBadges();
        decorateFiles();
      }
      // Keep every open GitHub tab on the same collapsed state, position and size.
      if (area === "local" && (changes.panelCollapsed || changes.panelPosition || changes.panelSize)) {
        // Our own write echoes back here; skip it while the collapse animation is running.
        const collapsed = changes.panelCollapsed && Boolean(changes.panelCollapsed.newValue);
        if (changes.panelCollapsed && !state.animating && collapsed !== state.collapsed) {
          state.collapsed = collapsed;
          render();
        }
        if (changes.panelPosition) {
          state.position = validPosition(changes.panelPosition.newValue);
        }
        if (changes.panelSize) {
          state.size = validSize(changes.panelSize.newValue);
        }
        applyPosition();
      }
    });
    const observer = new MutationObserver(debounce(sync, 250));
    observer.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener("turbo:load", sync);
    window.addEventListener("popstate", sync);
    // Capture: the newer diff view may scroll an inner element instead of the window.
    document.addEventListener("scroll", throttleFrame(updateActiveFile), { passive: true, capture: true });
    // GitHub's Viewed toggle flips a checkbox or aria-pressed, which the childList observer misses.
    const recheck = () => [50, 400, 1200].forEach((delay) => setTimeout(refreshViewed, delay));
    document.addEventListener("change", recheck, true);
    document.addEventListener("click", (event) => !event.target.closest?.("#review-link-panel") && recheck(), true);
    // A manual scroll cancels the post-jump correction.
    for (const type of ["wheel", "touchmove", "keydown", "mousedown"]) {
      window.addEventListener(
        type,
        () => {
          state.jumpToken += 1;
          state.jumpPath = null;
        },
        { passive: true, capture: true }
      );
    }
    sync();
  }

  function sync() {
    const pr = parsePullRequest(location.pathname);
    if (!pr) {
      teardown();
      return;
    }
    const key = `${pr.owner}/${pr.repo}#${pr.number}`;
    if (key !== state.prKey) {
      Object.assign(state, { prKey: key, data: null, error: null, focus: null, activePath: null, jumpPath: null, requestError: null });
      state.requested = new Set();
      state.requesting = new Set();
      state.hashes.clear();
      state.labels.clear();
      state.viewed.clear();
      load(pr);
    }
    state.pr = pr;
    ensurePanel();
    decorateFiles();
    refreshViewed();
  }

  function applySettings(next) {
    settings = next;
    t = Settings.translator(settings.languageId);
    // Badges live inside GitHub's diff headers, so the palette goes on the root element.
    Settings.applyTheme(document.documentElement, settings.themeId);
  }

  function parsePullRequest(pathname) {
    const match = PR_PATH.exec(pathname);
    if (!match) {
      return null;
    }
    const [, owner, repo, number, tab = ""] = match;
    return { owner, repo, number: Number(number), tab, base: `/${owner}/${repo}/pull/${number}` };
  }

  function load(pr, { force = false } = {}) {
    state.port?.disconnect();
    const key = state.prKey;
    const port = chrome.runtime.connect({ name: "review-link:analyze" });
    Object.assign(state, { port, loading: true, error: null, progress: null });
    clearBadges();
    render();

    const current = () => key === state.prKey && state.port === port;
    // Messages are applied one at a time; "start" awaits the diff anchor hashes.
    let queue = Promise.resolve();
    port.onMessage.addListener((message) => {
      queue = queue.then(() => (current() ? apply(message) : undefined)).catch(fail);
    });
    port.onDisconnect.addListener(() => {
      queue = queue.then(() => {
        if (current() && state.loading) {
          fail({ code: "error.disconnected", params: {} });
        }
      });
    });
    port.postMessage({ owner: pr.owner, repo: pr.repo, number: pr.number, force });

    async function apply(message) {
      if (message.type === "start") {
        state.data = { author: message.author, top: [], files: message.files };
        state.labels = uniqueLabels(message.files.map((file) => file.path));
        // API state first; refreshViewed() below overwrites it with the checkboxes the page shows.
        state.viewed = new Map(Object.entries(message.viewed || {}));
        state.requested = new Set(message.requested || []);
        await Promise.all(message.files.map(async (file) => state.hashes.set(file.path, await diffId(file.path))));
        const total = message.files.filter((file) => file.status === "pending").length;
        state.progress = { done: 0, total };
        refreshViewed();
        scheduleRender();
        decorateFiles();
      } else if (message.type === "file") {
        const index = state.data.files.findIndex((file) => file.path === message.file.path);
        if (index >= 0) {
          state.data.files[index] = message.file;
        }
        state.data.top = message.top;
        state.progress = { done: message.done, total: message.total };
        refreshBadge(message.file.path);
        scheduleRender();
      } else if (message.type === "done") {
        state.data.top = message.top;
        finish();
      } else if (message.type === "error") {
        fail(message.error);
      }
    }

    function fail(error) {
      if (!current()) {
        return;
      }
      state.error = error?.code ? error : { code: "error.unknown", params: { message: error?.message || String(error) } };
      // Keep what already arrived; mark the rest as not analyzed.
      for (const file of state.data?.files || []) {
        if (file.status === "pending") {
          file.status = "stopped";
        }
      }
      finish();
    }

    function finish() {
      state.loading = false;
      state.port = null;
      port.disconnect();
      render();
      clearBadges();
      decorateFiles();
    }
  }

  // Coalesces panel re-renders while results stream in.
  let renderPending = false;
  function scheduleRender() {
    if (renderPending) {
      return;
    }
    renderPending = true;
    requestAnimationFrame(() => {
      renderPending = false;
      render();
    });
  }

  function refreshBadge(path) {
    findFileContainer(path)?.querySelector(".review-link-badge")?.remove();
    decorateFiles();
  }

  // GitHub anchors every file in the diff as #diff-<sha256(path)>.
  async function diffId(path) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path));
    const hex = [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `diff-${hex}`;
  }

  function teardown() {
    state.port?.disconnect();
    state.port = null;
    dom.panel?.remove();
    dom.panel = null;
    clearBadges();
    state.prKey = null;
  }

  function ensurePanel() {
    if (dom.panel?.isConnected) {
      return;
    }
    dom.panel = el("section", { id: "review-link-panel" });
    document.body.appendChild(dom.panel);
    render();
  }

  function render() {
    const panel = dom.panel;
    if (!panel) {
      return;
    }
    // Rebuilding mid-drag would remove the element holding the pointer capture.
    if (state.interacting) {
      state.renderDeferred = true;
      return;
    }
    // Rebuilding the panel would reset the scroll positions of the body and the anchor list.
    const listScroll = panel.querySelector(".review-link-anchors")?.scrollTop || 0;
    const bodyScroll = panel.querySelector(".review-link-panel__body")?.scrollTop || 0;
    panel.replaceChildren();
    panel.classList.toggle("review-link-panel--collapsed", state.collapsed);
    if (state.collapsed) {
      panel.append(renderPill());
      applyPosition();
      return;
    }

    const ghost = "review-link-button review-link-button--ghost";
    const actions = el("div", { className: "review-link-panel__actions" }, [
      button(ghost, t("refresh"), () => state.pr && load(state.pr, { force: true })),
      button(ghost, t("settings"), () => chrome.runtime.sendMessage({ type: "review-link:open-options" })),
    ]);
    const header = el("div", { className: "review-link-panel__header", title: t("dragHint") }, [
      el("div", { className: "review-link-panel__title" }, [
        el("span", { textContent: "Review Link" }),
        el("span", { className: "review-link-panel__chevron", "aria-hidden": "true" }),
      ]),
      actions,
    ]);
    makeDraggable(header);
    // A plain click on the title bar collapses; makeDraggable swallows the click that ends a drag.
    header.addEventListener("click", (event) => {
      if (!event.target.closest("button")) {
        setCollapsed(true);
      }
    });
    // Everything below the title bar scrolls inside the panel, so a small panel never spills.
    const body = el("div", { className: "review-link-panel__body" }, [
      el("div", { className: "review-link-hint review-link-panel__subtitle", textContent: subtitle() }),
    ]);
    panel.append(header, body);
    if (state.loading) {
      const share = state.progress?.total ? state.progress.done / state.progress.total : 0;
      body.append(
        el("div", { className: "review-link-progress" }, [
          el("span", { className: "review-link-progress__fill", style: `width:${(share * 100).toFixed(1)}%` }),
        ])
      );
    }

    if (state.error) {
      body.append(el("div", { className: "review-link-error", textContent: errorText(state.error) }));
    }
    if (state.requestError) {
      body.append(el("div", { className: "review-link-error", textContent: errorText(state.requestError) }));
    }
    if (state.data) {
      body.append(renderTop(), renderFileAnchors());
      const list = body.querySelector(".review-link-anchors");
      if (list) {
        list.scrollTop = listScroll;
      }
    }
    body.scrollTop = bodyScroll;
    panel.append(...renderResizeHandles());
    applyPosition();
  }

  function renderPill() {
    const pill = button("review-link-pill", null, () => setCollapsed(false));
    pill.title = t("expandHint");
    pill.classList.toggle("review-link-pill--loading", state.loading);
    pill.append(
      el("span", { className: "review-link-pill__mark", "aria-hidden": "true" }),
      el("span", { textContent: "Review Link" })
    );
    const stats = viewedStats(state.data?.files || [], state.viewed);
    if (stats.total) {
      const count = el("span", { className: "review-link-pill__count", textContent: `${stats.done}/${stats.total}` });
      count.classList.toggle("review-link-pill__count--complete", stats.done === stats.total);
      pill.append(count);
    }
    makeDraggable(pill);
    return pill;
  }

  // Resize from any edge or corner. Each handle names the edges it moves ("n", "se", ...);
  // the opposite edges stay put. Double-click any handle to restore the default size and position.
  const RESIZE_EDGES = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

  function renderResizeHandles() {
    return RESIZE_EDGES.map((edges) => {
      const handle = el("span", {
        className: `review-link-resize review-link-resize--${edges}`,
        title: t("resizeHint"),
      });
      handle.addEventListener("dblclick", (event) => {
        event.stopPropagation();
        resetLayout();
      });
      handle.addEventListener("pointerdown", (event) => startResize(event, handle, edges));
      return handle;
    });
  }

  function startResize(event, handle, edges) {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const panel = dom.panel;
    const rect = panel.getBoundingClientRect();
    const margin = 8;
    state.position = { left: rect.left, top: rect.top };
    handle.setPointerCapture(event.pointerId);
    panel.classList.add("review-link-panel--resizing");
    panel.dataset.resizeEdges = edges;
    state.interacting = true;

    const onMove = (move) => {
      const dx = move.clientX - event.clientX;
      const dy = move.clientY - event.clientY;
      let { left, top } = state.position;
      let width = rect.width;
      let height = rect.height;
      if (edges.includes("e")) {
        width = clamp(rect.width + dx, MIN_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - rect.left - margin));
      }
      if (edges.includes("w")) {
        width = clamp(rect.width - dx, MIN_WIDTH, Math.max(MIN_WIDTH, rect.right - margin));
        left = rect.right - width;
      }
      if (edges.includes("s")) {
        height = clamp(rect.height + dy, MIN_HEIGHT, Math.max(MIN_HEIGHT, window.innerHeight - rect.top - margin));
      }
      if (edges.includes("n")) {
        height = clamp(rect.height - dy, MIN_HEIGHT, Math.max(MIN_HEIGHT, rect.bottom - margin));
        top = rect.bottom - height;
      }
      state.position = { left, top };
      state.size = { width, height };
      applyPosition();
    };
    let active = true;
    const onUp = () => {
      if (!active) {
        return;
      }
      active = false;
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      handle.removeEventListener("lostpointercapture", onUp);
      panel.classList.remove("review-link-panel--resizing");
      delete panel.dataset.resizeEdges;
      if (state.size) {
        chrome.storage.local.set({ panelSize: state.size, panelPosition: state.position });
      }
      endInteraction();
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
    handle.addEventListener("lostpointercapture", onUp);
  }

  // Dragging: the header (expanded) or the pill (collapsed) moves the panel. A press that
  // moves less than 4px stays a click, so the pill still expands and buttons still work.
  function makeDraggable(handle) {
    let suppressClick = false;
    handle.addEventListener(
      "click",
      (event) => {
        if (suppressClick) {
          suppressClick = false;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      { capture: true }
    );
    handle.addEventListener("pointerdown", (event) => {
      const onButton = event.target.closest("button");
      if (event.button !== 0 || (onButton && onButton !== handle)) {
        return;
      }
      const panel = dom.panel;
      const rect = panel.getBoundingClientRect();
      const start = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
      let moved = false;
      handle.setPointerCapture(event.pointerId);
      state.interacting = true;

      const onMove = (move) => {
        const dx = move.clientX - start.x;
        const dy = move.clientY - start.y;
        if (!moved && Math.hypot(dx, dy) < 4) {
          return;
        }
        moved = true;
        panel.classList.add("review-link-panel--dragging");
        state.position = { left: start.left + dx, top: start.top + dy };
        applyPosition();
      };
      let active = true;
      const onUp = () => {
        if (!active) {
          return;
        }
        active = false;
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onUp);
        handle.removeEventListener("lostpointercapture", onUp);
        panel.classList.remove("review-link-panel--dragging");
        if (moved) {
          suppressClick = true;
          // Save where the panel actually stopped, not where the pointer went past the edge.
          state.position = { left: parseFloat(panel.style.left), top: parseFloat(panel.style.top) };
          chrome.storage.local.set({ panelPosition: state.position });
        }
        endInteraction();
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
      handle.addEventListener("lostpointercapture", onUp);
    });
  }

  function endInteraction() {
    state.interacting = false;
    if (state.renderDeferred) {
      state.renderDeferred = false;
      // After the click that ends this press, so the click still reaches its handler.
      setTimeout(render, 0);
    }
  }

  // Keeps the whole panel inside the viewport; state.position and state.size keep what the
  // user chose, so the panel grows back once the window does.
  function applyPosition() {
    const panel = dom.panel;
    if (!panel) {
      return;
    }
    const margin = 8;
    const sized = state.size && !state.collapsed;
    panel.style.width = sized ? `${Math.round(clamp(state.size.width, MIN_WIDTH, window.innerWidth - 2 * margin))}px` : "";
    panel.style.height = sized ? `${Math.round(clamp(state.size.height, MIN_HEIGHT, window.innerHeight - 2 * margin))}px` : "";
    panel.style.maxWidth = sized ? "none" : "";
    panel.style.maxHeight = sized ? "none" : "";
    if (!state.position) {
      panel.style.left = "";
      panel.style.top = "";
      panel.style.right = "";
      return;
    }
    const maxLeft = Math.max(margin, window.innerWidth - panel.offsetWidth - margin);
    const maxTop = Math.max(margin, window.innerHeight - panel.offsetHeight - margin);
    panel.style.left = `${Math.round(clamp(state.position.left, margin, maxLeft))}px`;
    panel.style.top = `${Math.round(clamp(state.position.top, margin, maxTop))}px`;
    panel.style.right = "auto";
  }

  function resetLayout() {
    state.position = null;
    state.size = null;
    applyPosition();
    chrome.storage.local.remove(["panelPosition", "panelSize"]);
  }

  function validPosition(value) {
    return value && Number.isFinite(value.left) && Number.isFinite(value.top) ? { left: value.left, top: value.top } : null;
  }

  function validSize(value) {
    return value && Number.isFinite(value.width) && Number.isFinite(value.height)
      ? { width: value.width, height: value.height }
      : null;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function errorText({ code, params = {} }) {
    const time = params.resetAt
      ? new Date(params.resetAt).toLocaleTimeString(settings.languageId === "zh" ? "zh-CN" : "en-US")
      : "";
    return t(code, { ...params, time, detail: params.detail || "—" });
  }

  function subtitle() {
    if (state.loading) {
      return state.progress?.total
        ? t("loadingProgress", { done: state.progress.done, total: state.progress.total })
        : t("loading");
    }
    if (!state.data) {
      return t("subtitleIdle");
    }
    return state.data.author ? t("subtitleAuthor", { author: state.data.author }) : t("subtitle");
  }

  function renderTop() {
    const section = el("div", { className: "review-link-section" }, [
      el("div", { className: "review-link-label", textContent: t("topTitle") }),
    ]);
    if (!state.data.top.length) {
      section.append(el("div", { className: "review-link-hint", textContent: state.loading ? t("loading") : t("noHistory") }));
      return section;
    }
    for (const [index, person] of state.data.top.entries()) {
      const row = button(
        `review-link-person${state.focus === person.login ? " review-link-person--active" : ""}`,
        null,
        () => toggleFocus(person.login)
      );
      const stats = viewedStats(personFiles(person.login), state.viewed);
      row.title = [
        state.focus === person.login ? t("unfocus") : t("focusPerson", { login: person.login }),
        t("personViewed", { login: person.login, done: stats.done, total: stats.total }),
      ].join("\n");
      row.append(
        el("span", { className: "review-link-person__rank", textContent: String(index + 1) }),
        el("span", { className: "review-link-person__name", textContent: `@${person.login}` }),
        renderViewed(stats, `${stats.done}/${stats.total}`),
        el("span", { className: "review-link-person__percent", textContent: percent(person.share) }),
        el("span", { className: "review-link-bar" }, [
          el("span", { className: "review-link-bar__fill", style: `width:${(person.share * 100).toFixed(1)}%` }),
        ])
      );
      section.append(el("div", { className: "review-link-person-row" }, [row, renderRequestButton(person.login)]));
    }
    return section;
  }

  // "Request" asks GitHub for a review from this person; once requested it stays disabled.
  function renderRequestButton(login) {
    const requested = state.requested.has(login);
    const busy = state.requesting.has(login);
    const node = button(
      `review-link-button review-link-request${requested ? " review-link-request--done" : ""}`,
      busy ? "…" : requested ? t("requested") : t("request"),
      () => requestReview(login)
    );
    node.disabled = requested || busy;
    node.title = requested ? t("requestedHint", { login }) : t("requestHint", { login });
    return node;
  }

  async function requestReview(login) {
    const pr = state.pr;
    const key = state.prKey;
    if (!pr || state.requested.has(login) || state.requesting.has(login)) {
      return;
    }
    state.requesting.add(login);
    state.requestError = null;
    render();
    let response;
    try {
      response = await chrome.runtime.sendMessage({
        type: "review-link:request-review",
        owner: pr.owner,
        repo: pr.repo,
        number: pr.number,
        login,
      });
    } catch {
      response = { ok: false, error: { code: "error.disconnected", params: {} } };
    }
    if (key !== state.prKey) {
      return;
    }
    state.requesting.delete(login);
    if (response?.ok) {
      state.requested = new Set([...response.requested, login]);
    } else {
      state.requestError = response?.error || { code: "error.unknown", params: { message: "no response" } };
    }
    render();
  }

  // Files that count as this person's: they lead the file or hold at least 20% of its history.
  function personFiles(login) {
    return (state.data?.files || []).filter((file) => file.status === "ok" && isFocusFile(file, login));
  }

  // GitHub-style viewed progress: a short bar plus "done/total"; marked complete at 100%.
  function renderViewed({ done, total }, text) {
    const node = el("span", { className: "review-link-viewed" }, [
      el("span", { className: "review-link-viewed__bar" }, [
        el("span", { className: "review-link-viewed__fill", style: `width:${total ? ((done / total) * 100).toFixed(1) : 0}%` }),
      ]),
      el("span", { className: "review-link-viewed__text", textContent: text }),
    ]);
    node.classList.toggle("review-link-viewed--complete", total > 0 && done === total);
    return node;
  }

  function renderFileAnchors() {
    const files = visibleFiles();
    const title = state.focus
      ? t("focusFilesTitle", { login: state.focus, count: files.length })
      : t("filesTitle", { count: files.length });
    const stats = viewedStats(files, state.viewed);
    const list = el("div", { className: "review-link-anchors" });
    for (const file of files) {
      const lead = file.shares[0];
      const focusShare = state.focus ? shareOf(file, state.focus) : null;
      const viewed = state.viewed.get(file.path) === true;
      const label = state.labels.get(file.path) || { dir: "", name: file.path };
      const item = el("div", {
        className: `review-link-anchor-item${file.path === state.activePath ? " review-link-anchor-item--active" : ""}${viewed ? " review-link-anchor-item--viewed" : ""}`,
      });
      item.dataset.path = file.path;
      const check = button(`review-link-check${viewed ? " review-link-check--on" : ""}`, null, () => toggleViewed(file.path));
      check.title = viewed ? t("unmarkViewed") : t("markViewed");
      check.setAttribute("aria-pressed", String(viewed));
      const jump = button("review-link-anchor-item__jump", null, () => jumpTo(file.path));
      jump.title = file.path;
      jump.append(
        el("span", { className: "review-link-anchor-item__path" }, [
          el("span", { className: "review-link-anchor-item__dir", textContent: label.dir }),
          el("span", { className: "review-link-anchor-item__name", textContent: label.name }),
        ]),
        el("span", {
          className: "review-link-anchor-item__meta",
          textContent:
            file.status === "pending"
              ? "…"
              : focusShare != null
                ? percent(focusShare)
                : lead
                  ? `@${lead.login} ${percent(lead.share)}`
                  : "—",
        })
      );
      item.append(check, jump);
      list.append(item);
    }
    return el("div", { className: "review-link-section review-link-section--files" }, [
      el("div", { className: "review-link-label review-link-label--row" }, [
        el("span", { textContent: title }),
        renderViewed(stats, t("viewedCount", stats)),
      ]),
      list,
    ]);
  }

  function visibleFiles() {
    const files = state.data?.files || [];
    if (!state.focus) {
      return files;
    }
    return files
      .filter((file) => isFocusFile(file, state.focus))
      .sort((a, b) => shareOf(b, state.focus) - shareOf(a, state.focus));
  }

  function decorateFiles() {
    if (!state.data) {
      return;
    }
    for (const file of state.data.files) {
      const container = findFileContainer(file.path);
      if (!container) {
        continue;
      }
      container.classList.toggle("review-link-file--focus", Boolean(state.focus) && isFocusFile(file, state.focus));
      container.classList.toggle("review-link-file--dim", Boolean(state.focus) && !isFocusFile(file, state.focus));
      if (container.querySelector(":scope .review-link-badge")) {
        continue;
      }
      const badge = renderBadge(file);
      // GitHub's newer diff view: put the badge right after the file name, before the
      // toolbar, so it stays visible next to the path instead of at the far right.
      const reactHeader = container.querySelector("[class*='diff-file-header']");
      const nameBlock = reactHeader?.querySelector("h3")?.parentElement;
      if (nameBlock && nameBlock.parentElement === reactHeader) {
        badge.classList.add("review-link-badge--inline");
        nameBlock.after(badge);
        continue;
      }
      const header =
        container.querySelector(".file-header .file-info") ||
        container.querySelector(".file-header") ||
        reactHeader ||
        container.querySelector("[class*='DiffFileHeader']") ||
        container.firstElementChild ||
        container;
      header.append(badge);
    }
  }

  function findFileContainer(path) {
    const id = state.hashes.get(path);
    const byId = id && document.getElementById(id);
    if (byId) {
      return byId;
    }
    // Path attributes also appear in GitHub's file tree and on comment threads; only accept
    // elements in the diff itself, or a click would scroll the sidebar instead of the page.
    const escaped = CSS.escape(path);
    const candidates = document.querySelectorAll(`[data-tagsearch-path="${escaped}"], [data-file-path="${escaped}"]`);
    return [...candidates].find((node) => !node.closest("[role='tree'], file-tree, nav, #review-link-panel")) || null;
  }

  // GitHub's per-file "Viewed" control: the classic checkbox, or a toggle button in the newer view.
  function viewedControl(container) {
    const box = container.querySelector("input.js-reviewed-checkbox, input[type='checkbox'][name='viewed']");
    if (box) {
      return { node: box, viewed: box.checked };
    }
    for (const node of container.querySelectorAll("button[aria-pressed], button[aria-checked], [role='checkbox'][aria-checked]")) {
      if (/\bviewed\b/i.test(`${node.getAttribute("aria-label") || ""} ${node.textContent}`)) {
        return { node, viewed: node.getAttribute("aria-pressed") === "true" || node.getAttribute("aria-checked") === "true" };
      }
    }
    return null;
  }

  // Reads the Viewed state of every file GitHub has rendered; files it has not rendered keep
  // the last known value (from the page or the API).
  function refreshViewed() {
    if (!state.data) {
      return;
    }
    let changed = false;
    for (const file of state.data.files) {
      const container = findFileContainer(file.path);
      const control = container && viewedControl(container);
      if (!control) {
        continue;
      }
      const pending = state.pendingViewed;
      if (pending?.path === file.path) {
        state.pendingViewed = null;
        if (Date.now() < pending.until && control.viewed !== pending.viewed) {
          control.node.click();
          state.viewed.set(file.path, pending.viewed);
          changed = true;
          continue;
        }
      }
      if (state.viewed.get(file.path) !== control.viewed) {
        state.viewed.set(file.path, control.viewed);
        changed = true;
      }
    }
    if (changed) {
      scheduleRender();
    }
  }

  // The panel's checkbox drives GitHub's own Viewed control, so GitHub stays the source of truth.
  function toggleViewed(path) {
    const container = findFileContainer(path);
    const control = container && viewedControl(container);
    if (control) {
      control.node.click();
      state.viewed.set(path, !control.viewed);
      render();
      return;
    }
    // GitHub has not rendered this file yet: go there and tick it once its header shows up.
    state.pendingViewed = { path, viewed: state.viewed.get(path) !== true, until: Date.now() + 5000 };
    jumpTo(path);
  }

  // WebEcho-style anchor: dot, connector line, then a bubble with the people.
  function renderBadge(file) {
    const bubble = el("span", { className: "review-link-bubble" });
    if (file.status !== "ok") {
      bubble.append(el("span", { className: "review-link-bubble__muted", textContent: file.status ? t(`status.${file.status}`) : "—" }));
    } else {
      const shown = file.shares.slice(0, BADGE_PEOPLE);
      for (const person of shown) {
        const chip = button("review-link-chip", `@${person.login} ${percent(person.share)}`, () => toggleFocus(person.login));
        chip.classList.toggle("review-link-chip--active", state.focus === person.login);
        bubble.append(chip);
      }
      const rest = 1 - shown.reduce((sum, person) => sum + person.share, 0);
      if (rest >= 0.005) {
        bubble.append(el("span", { className: "review-link-bubble__muted", textContent: t("others", { percent: percent(rest) }) }));
      }
    }
    const badge = el("span", { className: "review-link-badge", title: t("badgeTitle") }, [
      el("span", { className: "review-link-dot" }),
      el("span", { className: "review-link-connector" }),
      bubble,
    ]);
    badge.classList.toggle("review-link-badge--pending", file.status === "pending");
    if (file.status === "ok") {
      badge.classList.add("review-link-badge--enter");
    }
    // Keep clicks from toggling or collapsing GitHub's file header.
    badge.addEventListener("click", (event) => event.stopPropagation());
    return badge;
  }

  function clearBadges() {
    document.querySelectorAll(".review-link-badge").forEach((node) => node.remove());
    document
      .querySelectorAll(".review-link-file--focus, .review-link-file--dim")
      .forEach((node) => node.classList.remove("review-link-file--focus", "review-link-file--dim"));
  }

  function toggleFocus(login) {
    state.focus = state.focus === login ? null : login;
    render();
    clearBadges();
    decorateFiles();
    const first = visibleFiles()[0];
    if (state.focus && first && findFileContainer(first.path)) {
      jumpTo(first.path);
    }
  }

  function jumpTo(path) {
    if (!state.pr) {
      return;
    }
    const id = state.hashes.get(path);
    const token = ++state.jumpToken;
    // Stays the highlighted file until the user scrolls, even if it cannot reach the top
    // (the last files of a PR).
    state.jumpPath = path;
    setActive(path);
    if (findFileContainer(path)) {
      if (id) {
        history.replaceState(history.state, "", `#${id}`);
      }
      settleOn(path, token);
      return;
    }
    // GitHub has not rendered that file yet (lazy or virtualized diff): its own file tree link
    // knows how to bring it in; afterwards we line it up below the sticky bars.
    const treeLink = id && document.querySelector(`a[href="#${CSS.escape(id)}"]`);
    if (treeLink) {
      treeLink.click();
      settleOn(path, token);
      return;
    }
    // Not on the diff tab: let GitHub resolve the hash there.
    const onDiffTab = state.pr.tab === "files" || state.pr.tab === "changes";
    const target = onDiffTab ? location.pathname : `${state.pr.base}/files`;
    location.assign(`${target}${id ? `#${id}` : ""}`);
  }

  // Puts the file's top edge right under GitHub's sticky bars, then keeps correcting for a
  // couple of seconds because diffs above it keep loading and push it down. Any user scroll
  // input (wheel, touch, key) bumps jumpToken and stops the correction.
  function settleOn(path, token) {
    const delays = [0, 120, 300, 600, 1000, 1600, 2400];
    let index = 0;
    const step = () => {
      if (token !== state.jumpToken) {
        return;
      }
      const container = findFileContainer(path);
      if (container) {
        alignTop(container);
        refreshViewed();
      }
      index += 1;
      if (index < delays.length) {
        setTimeout(step, delays[index] - delays[index - 1]);
      }
    };
    step();
  }

  function alignTop(container) {
    const scroller = scrollParent(container);
    const scrollBy = (delta) => scroller.scrollBy({ top: delta, behavior: "instant" });
    const x = Math.min(window.innerWidth - 1, Math.max(0, container.getBoundingClientRect().left + 40));
    // Stickies can change once the page scrolls (GitHub's toolbar sticks only after the PR
    // header leaves), so measure after a first move and adjust once more.
    for (let pass = 0; pass < 2; pass += 1) {
      state.stickyOffset = stickyBottom(x, container);
      const delta = container.getBoundingClientRect().top - state.stickyOffset;
      if (Math.abs(delta) > 2) {
        scrollBy(delta);
      }
    }
  }

  // Bottom edge of the fixed/sticky bars stacked at the top of the viewport at column x,
  // ignoring bars that belong to file containers (they scroll away with their file).
  function stickyBottom(x, target) {
    let bottom = 0;
    for (let probe = 0; probe < 6; probe += 1) {
      let next = bottom;
      for (const node of document.elementsFromPoint(x, bottom + 1)) {
        const bar = stuckAncestor(node, target);
        if (bar) {
          next = Math.max(next, bar.getBoundingClientRect().bottom);
        }
      }
      if (next <= bottom + 0.5) {
        break;
      }
      bottom = next;
    }
    return Math.min(bottom, window.innerHeight / 2);
  }

  function stuckAncestor(node, target) {
    let bar = null;
    for (let current = node; current && current !== document.body; current = current.parentElement) {
      if (current === target || current.id === "review-link-panel" || isFileContainer(current)) {
        return null;
      }
      if (!bar) {
        const position = getComputedStyle(current).position;
        if (position === "fixed" || position === "sticky") {
          bar = current;
        }
      }
    }
    return bar;
  }

  function isFileContainer(node) {
    return (
      FILE_ID.test(node.id) ||
      node.classList.contains("js-file") ||
      ((node.hasAttribute("data-tagsearch-path") || node.hasAttribute("data-file-path")) &&
        !node.closest("[role='tree'], file-tree, nav"))
    );
  }

  function scrollParent(node) {
    for (let current = node.parentElement; current && current !== document.body; current = current.parentElement) {
      const overflow = getComputedStyle(current).overflowY;
      if ((overflow === "auto" || overflow === "scroll" || overflow === "overlay") && current.scrollHeight > current.clientHeight) {
        return current;
      }
    }
    return window;
  }

  function updateActiveFile() {
    if (!state.data || !dom.panel) {
      return;
    }
    if (state.jumpPath) {
      setActive(state.jumpPath);
      return;
    }
    const line = Math.max(state.stickyOffset, 60) + 24;
    let current = null;
    for (const file of state.data.files) {
      const container = findFileContainer(file.path);
      if (container && container.getBoundingClientRect().top <= line) {
        current = file.path;
      }
    }
    if (current) {
      setActive(current);
    }
  }

  function setActive(path) {
    if (state.activePath === path) {
      return;
    }
    state.activePath = path;
    dom.panel?.querySelectorAll(".review-link-anchor-item").forEach((item) => {
      const active = item.dataset.path === path;
      item.classList.toggle("review-link-anchor-item--active", active);
      if (active) {
        keepVisible(item);
      }
    });
  }

  // Scroll only the anchor list, never the page.
  function keepVisible(item) {
    const list = item.parentElement;
    if (!list) {
      return;
    }
    if (item.offsetTop < list.scrollTop) {
      list.scrollTop = item.offsetTop;
    } else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
    }
  }

  // Collapse shrinks the panel into the pill's spot and expand grows it back out, both by
  // animating clip-path, so the text never stretches.
  async function setCollapsed(collapsed) {
    if (collapsed === state.collapsed || state.animating) {
      return;
    }
    chrome.storage.local.set({ panelCollapsed: collapsed });
    const panel = dom.panel;
    if (!panel || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      state.collapsed = collapsed;
      render();
      return;
    }
    state.animating = true;
    try {
      if (collapsed) {
        const from = panel.getBoundingClientRect();
        const pill = measurePill(panel);
        // The pill keeps the panel's anchored corner: top-left once moved, top-right by default.
        const left = state.position ? from.left : from.right - pill.width;
        const to = { left, top: from.top, right: left + pill.width, bottom: from.top + pill.height };
        const animation = panel.animate(
          [{ clipPath: "inset(0 round 16px)", opacity: 1 }, { clipPath: insetFor(from, to), opacity: 0.3 }],
          { duration: 220, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "forwards" }
        );
        await animation.finished.catch(() => {});
        state.collapsed = true;
        render();
        // Drop the held last frame only after the pill is in place, so nothing flashes.
        animation.cancel();
        dom.panel?.firstElementChild?.animate([{ opacity: 0, transform: "scale(0.9)" }, { opacity: 1, transform: "none" }], {
          duration: 160,
          easing: "ease-out",
        });
      } else {
        const from = panel.getBoundingClientRect();
        state.collapsed = false;
        render();
        const to = panel.getBoundingClientRect();
        await panel
          .animate([{ clipPath: insetFor(to, from), opacity: 0.4 }, { clipPath: "inset(0 round 16px)", opacity: 1 }], {
            duration: 260,
            easing: "cubic-bezier(0.2, 0.75, 0.2, 1)",
          })
          .finished.catch(() => {});
      }
    } finally {
      state.animating = false;
    }
  }

  // Size of the collapsed pill, measured inside the panel so it gets the same fonts.
  function measurePill(panel) {
    const probe = renderPill();
    probe.style.cssText = "position:absolute;visibility:hidden;left:0;top:0";
    panel.append(probe);
    const size = { width: probe.offsetWidth, height: probe.offsetHeight };
    probe.remove();
    return size;
  }

  // clip-path that shows only `inner` (viewport rect) inside `outer`, with round ends like the pill.
  function insetFor(outer, inner) {
    const edge = (value) => `${Math.max(0, value).toFixed(1)}px`;
    return `inset(${edge(inner.top - outer.top)} ${edge(outer.right - inner.right)} ${edge(outer.bottom - inner.bottom)} ${edge(inner.left - outer.left)} round 999px)`;
  }

  function percent(share) {
    return `${Math.round(share * 100)}%`;
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key === "className" || key === "textContent" || key === "id" || key === "title") {
        node[key] = value;
      } else {
        node.setAttribute(key, value);
      }
    }
    node.append(...children);
    return node;
  }

  function button(className, text, onClick) {
    const node = el("button", { type: "button", className });
    if (text != null) {
      node.textContent = text;
    }
    node.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return node;
  }

  function debounce(fn, wait) {
    let timer = null;
    return () => {
      clearTimeout(timer);
      timer = setTimeout(fn, wait);
    };
  }

  function throttleFrame(fn) {
    let pending = false;
    return () => {
      if (pending) {
        return;
      }
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        fn();
      });
    };
  }
})();
