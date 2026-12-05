/* Viewer page controller. */
(function () {
  "use strict";

  const API = window.WebhookerAPI;
  if (!API || !API.requireAuth()) {
    return;
  }

  const els = {
    body: document.getElementById("logs-body"),
    table: document.getElementById("log-table"),
    emptyState: document.getElementById("empty-state"),
    emptyTitle: document.getElementById("empty-title"),
    emptyText: document.getElementById("empty-text"),
    emptyCopy: document.getElementById("empty-copy"),
    summary: document.getElementById("result-summary"),
    shown: document.getElementById("shown-count"),
    loadMore: document.getElementById("load-more"),
    search: document.getElementById("search-input"),
    method: document.getElementById("method-filter"),
    pause: document.getElementById("pause-button"),
    pauseLabel: document.getElementById("pause-label"),
    pauseCount: document.getElementById("pause-count"),
    iconPause: document.querySelector(".icon-pause"),
    iconPlay: document.querySelector(".icon-play"),
    activeFilters: document.getElementById("active-filters"),
    activeFiltersText: document.getElementById("active-filters-text"),
    resetFilters: document.getElementById("reset-filters"),
    connectionPill: document.getElementById("connection-pill"),
    connectionText: document.getElementById("connection-text"),
    apiLabel: document.getElementById("api-label"),
    endpoint: document.getElementById("endpoint-url"),
    logFile: document.getElementById("log-file"),
    statTotal: document.getElementById("stat-total"),
    statLoaded: document.getElementById("stat-loaded"),
    statClients: document.getElementById("stat-clients"),
    statUptime: document.getElementById("stat-uptime"),
    version: document.getElementById("version-label"),
    refreshStats: document.getElementById("refresh-stats"),
    toastStack: document.getElementById("toast-stack")
  };

  const dateFormatter = new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit"
  });
  const timeFormatter = new Intl.DateTimeFormat("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  const fullFormatter = new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  const numberFormatter = new Intl.NumberFormat("ru-RU");
  const METHOD_CLASSES = new Set(["post", "get", "put", "patch", "delete", "head", "options"]);

  const state = {
    entries: [],
    total: 0,
    allTotal: 0,
    loaded: 0,
    offset: 0,
    limit: 100,
    hasMore: false,
    query: "",
    method: "",
    loading: false,
    initialLoaded: false,
    reloadQueued: false,
    expanded: new Set(),
    freshIds: new Set(),
    paused: false,
    pending: [],
    ws: null,
    reconnectTimer: null,
    reconnectDelay: 1000,
    intentionalClose: false,
    statsTimer: null,
    searchTimer: null,
    authRedirecting: false,
    logFile: ""
  };

  const apiBase = API.getApiBase();
  const webhookUrl = API.webhookUrl();
  els.apiLabel.textContent = "API · " + apiBase;
  els.apiLabel.title = apiBase;
  els.endpoint.textContent = webhookUrl;
  els.endpoint.title = webhookUrl;

  // ------------------------------------------------------------------------
  // Formatting helpers
  // ------------------------------------------------------------------------

  function parseDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function formatDate(value) {
    const date = parseDate(value);
    return date ? dateFormatter.format(date) : "—";
  }

  function formatTime(value) {
    const date = parseDate(value);
    return date ? timeFormatter.format(date) : "—";
  }

  function formatFull(value) {
    const date = parseDate(value);
    return date ? fullFormatter.format(date) : value || "—";
  }

  function formatNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? numberFormatter.format(number) : "0";
  }

  function formatUptime(seconds) {
    const total = Math.max(0, Number(seconds) || 0);
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (days > 0) {
      return days + "д " + String(hours).padStart(2, "0") + "ч";
    }
    if (hours > 0) {
      return hours + "ч " + String(minutes).padStart(2, "0") + "м";
    }
    if (minutes > 0) {
      return minutes + "м " + String(Math.floor(total % 60)).padStart(2, "0") + "с";
    }
    return Math.floor(total) + "с";
  }

  function contentTypeOf(entry) {
    const raw = entry.content_type || "";
    return raw.split(";", 1)[0].trim();
  }

  function queryCount(entry) {
    if (!entry.query || typeof entry.query !== "object") {
      return 0;
    }
    return Object.keys(entry.query).length;
  }

  function methodClass(method) {
    const normalized = String(method || "").toLowerCase();
    return METHOD_CLASSES.has(normalized) ? normalized : "other";
  }

  function matchesFilters(entry) {
    if (state.method && String(entry.method || "").toUpperCase() !== state.method) {
      return false;
    }
    const needle = state.query.trim().toLowerCase();
    if (!needle) {
      return true;
    }
    const body = typeof entry.body === "string" ? entry.body.slice(0, 200000) : "";
    const haystack = [
      entry.ip,
      entry.peer_ip,
      entry.method,
      entry.path,
      body,
      entry.content_type,
      entry.user_agent,
      JSON.stringify(entry.query || {}),
      JSON.stringify(entry.headers || {})
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(needle);
  }

  function sortNewestFirst() {
    state.entries.sort(function (a, b) {
      return Number(b.id) - Number(a.id);
    });
  }

  function markFresh(id) {
    state.freshIds.add(id);
    setTimeout(function () {
      state.freshIds.delete(id);
    }, 1400);
  }

  // ------------------------------------------------------------------------
  // DOM builders
  // ------------------------------------------------------------------------

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined && text !== null) {
      node.textContent = String(text);
    }
    return node;
  }

  function iconSvg(path, viewBox) {
    return (
      '<svg viewBox="' + (viewBox || "0 0 20 20") + '" fill="none" stroke="currentColor" ' +
      'stroke-width="1.7" aria-hidden="true"><path d="' + path +
      '" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    );
  }

  function buildTimeCell(entry) {
    const wrapper = element("div", "time-cell");
    wrapper.appendChild(element("span", "time-cell__date", formatDate(entry.received_at)));
    const time = element("span", "time-cell__time", formatTime(entry.received_at));
    time.title = formatFull(entry.received_at);
    wrapper.appendChild(time);
    return wrapper;
  }

  function buildPathCell(entry) {
    const wrapper = element("div", "path-cell");
    const path = element("span", "path-cell__text", entry.path || "/");
    path.title = entry.path || "/";
    wrapper.appendChild(path);
    const count = queryCount(entry);
    if (count > 0) {
      const pill = element("span", "query-pill", "?" + count);
      pill.title = count === 1 ? "1 query-параметр" : count + " query-параметра";
      wrapper.appendChild(pill);
    }
    return wrapper;
  }

  function buildIpCell(entry) {
    const cell = element("div", "ip-cell", entry.ip || "—");
    cell.title = entry.ip || "";
    if (entry.peer_ip && entry.peer_ip !== entry.ip) {
      const peer = element("span", "ip-cell__proxy", "peer: " + entry.peer_ip);
      cell.appendChild(peer);
    }
    return cell;
  }

  function buildTypeCell(entry) {
    const wrapper = element("div", "type-cell");
    const type = contentTypeOf(entry) || "—";
    const text = element("span", "type-cell__text", type);
    text.title = entry.content_type || type;
    wrapper.appendChild(text);
    if (entry.body_truncated) {
      const mark = element("span", "truncated-mark", "◐");
      mark.title = "Тело сохранено не полностью";
      wrapper.appendChild(mark);
    }
    return wrapper;
  }

  function buildDetailCard(title, options) {
    const card = element("div", "detail-card" + (options && options.full ? " detail-card--full" : ""));
    const head = element("div", "detail-card__head");
    head.appendChild(element("span", "detail-card__title", title));
    if (options && options.badge) {
      head.appendChild(element("span", "detail-card__badge" + (options.warn ? " detail-card__badge--warn" : ""), options.badge));
    }
    if (options && options.copyValue !== undefined) {
      const copyButton = element("button", "copy-mini", "Копировать");
      copyButton.type = "button";
      copyButton.innerHTML = iconSvg("M8 3.5h6.5A2.5 2.5 0 0 1 17 6v7.5M5.5 7h6A1.5 1.5 0 0 1 13 8.5v7A1.5 1.5 0 0 1 11.5 17h-6A1.5 1.5 0 0 1 4 15.5v-7A1.5 1.5 0 0 1 5.5 7Z", "0 0 20 20");
      copyButton.addEventListener("click", function (event) {
        event.stopPropagation();
        copyText(options.copyValue, "Скопировано");
      });
      head.appendChild(copyButton);
    }
    card.appendChild(head);
    return card;
  }

  function buildBodyText(entry) {
    if (!entry.body) {
      return null;
    }
    if (entry.body_encoding === "base64") {
      return entry.body;
    }
    let text = entry.body;
    if (contentTypeOf(entry).includes("json") || /^[\s]*[\[{]/.test(text)) {
      try {
        const parsed = JSON.parse(text);
        if (parsed !== null && typeof parsed === "object") {
          text = JSON.stringify(parsed, null, 2);
        }
      } catch (error) {
        // Keep the original body if it is not valid JSON.
      }
    }
    if (text.length > 200000) {
      text = text.slice(0, 200000) + "\n\n… [предпросмотр обрезан]";
    }
    return text;
  }

  function buildKvList(items) {
    const list = element("ul", "kv-list");
    for (const item of items) {
      const row = element("li", "kv-row");
      row.appendChild(element("span", "kv-row__key", item.key));
      row.appendChild(element("span", "kv-row__value", item.value));
      list.appendChild(row);
    }
    return list;
  }

  function buildDetail(entry) {
    const row = document.createElement("tr");
    row.className = "detail-row";
    const cell = document.createElement("td");
    cell.colSpan = 7;
    cell.id = "detail-" + entry.id;

    const panel = element("div", "detail-panel");
    const meta = element("div", "detail-meta");

    function metaItem(key, value, extraClass) {
      const item = element("div", "detail-meta__item");
      item.appendChild(element("span", "detail-meta__key", key));
      item.appendChild(element("span", "detail-meta__value" + (extraClass ? " " + extraClass : ""), value));
      meta.appendChild(item);
    }

    metaItem("id", "#" + entry.id);
    metaItem("получен", formatFull(entry.received_at));
    metaItem("протокол", "HTTP " + (entry.http_version || "—") + " · " + (entry.scheme || "http"));
    metaItem("status", String(entry.response_status || 200) + " OK", "detail-meta__value--ok");
    if (entry.client_port) {
      metaItem("порт клиента", String(entry.client_port));
    }
    if (entry.peer_ip && entry.peer_ip !== entry.ip) {
      metaItem("peer", entry.peer_ip);
    }

    const copyJson = element("button", "copy-mini", "Копировать JSON");
    copyJson.type = "button";
    copyJson.addEventListener("click", function (event) {
      event.stopPropagation();
      copyText(JSON.stringify(entry, null, 2), "Запись скопирована в JSON");
    });
    meta.appendChild(copyJson);
    panel.appendChild(meta);

    const grid = element("div", "detail-grid");

    const bodyCard = buildDetailCard("Тело запроса", {
      full: true,
      badge: API.formatBytes(entry.body_size) + (entry.body_encoding === "base64" ? " · base64" : ""),
      warn: entry.body_truncated,
      copyValue: entry.body || ""
    });
    if (entry.body_truncated) {
      const warning = element("div", "detail-empty", "Тело было обрезано при сохранении. Полный размер: " + API.formatBytes(entry.body_size) + ".");
      bodyCard.appendChild(warning);
    }
    const bodyText = buildBodyText(entry);
    const pre = element("pre", "detail-body");
    if (bodyText === null) {
      pre.classList.add("detail-body--empty");
      pre.textContent = "Тело запроса отсутствует.";
    } else {
      pre.textContent = bodyText;
    }
    bodyCard.appendChild(pre);
    grid.appendChild(bodyCard);

    const headerEntries = Object.entries(entry.headers || {}).sort(function (a, b) {
      return a[0].localeCompare(b[0]);
    });
    const headersCard = buildDetailCard("Заголовки", {
      badge: headerEntries.length ? String(headerEntries.length) : "",
      copyValue: headerEntries.length
        ? headerEntries.map(function (pair) { return pair[0] + ": " + pair[1]; }).join("\n")
        : ""
    });
    if (headerEntries.length) {
      headersCard.appendChild(buildKvList(headerEntries.map(function (pair) {
        return { key: pair[0], value: pair[1] };
      })));
    } else {
      headersCard.appendChild(element("div", "detail-empty", "Заголовков нет."));
    }
    grid.appendChild(headersCard);

    const queryEntries = Object.entries(entry.query || {});
    const queryCard = buildDetailCard("Query-параметры", {
      badge: queryEntries.length ? String(queryEntries.length) : "",
      copyValue: queryEntries.length
        ? queryEntries.map(function (pair) { return pair[0] + "=" + pair[1].join("&" + pair[0] + "="); }).join("\n")
        : ""
    });
    if (queryEntries.length) {
      queryCard.appendChild(buildKvList(queryEntries.map(function (pair) {
        return { key: pair[0], value: pair[1].join("\n") };
      })));
    } else {
      queryCard.appendChild(element("div", "detail-empty", "Query-параметров нет."));
    }
    grid.appendChild(queryCard);

    panel.appendChild(grid);
    cell.appendChild(panel);
    row.appendChild(cell);
    return row;
  }

  function buildRow(entry) {
    const row = document.createElement("tr");
    row.className = "log-row";
    row.dataset.id = String(entry.id);
    if (state.expanded.has(entry.id)) {
      row.classList.add("is-expanded");
    }
    if (state.freshIds.has(entry.id)) {
      row.classList.add("is-new");
    }

    const expandCell = document.createElement("td");
    expandCell.className = "cell-expand";
    const toggle = element("button", "row-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", state.expanded.has(entry.id) ? "true" : "false");
    toggle.setAttribute("aria-controls", "detail-" + entry.id);
    toggle.setAttribute("aria-label", (state.expanded.has(entry.id) ? "Свернуть" : "Раскрыть") + " запрос #" + entry.id);
    toggle.title = state.expanded.has(entry.id) ? "Свернуть" : "Показать детали";
    toggle.innerHTML = iconSvg("M7 5l6 5-6 5");
    expandCell.appendChild(toggle);
    row.appendChild(expandCell);

    const timeCell = document.createElement("td");
    timeCell.appendChild(buildTimeCell(entry));
    row.appendChild(timeCell);

    const methodCell = document.createElement("td");
    const badge = element("span", "method-badge method-badge--" + methodClass(entry.method), entry.method || "—");
    methodCell.appendChild(badge);
    row.appendChild(methodCell);

    const pathCell = document.createElement("td");
    pathCell.appendChild(buildPathCell(entry));
    row.appendChild(pathCell);

    const ipCell = document.createElement("td");
    ipCell.appendChild(buildIpCell(entry));
    row.appendChild(ipCell);

    const sizeCell = document.createElement("td");
    sizeCell.appendChild(element("span", "muted-cell", API.formatBytes(entry.body_size)));
    sizeCell.title = String(entry.body_size) + " байт";
    row.appendChild(sizeCell);

    const typeCell = document.createElement("td");
    typeCell.appendChild(buildTypeCell(entry));
    row.appendChild(typeCell);

    const fragment = document.createDocumentFragment();
    fragment.appendChild(row);
    if (state.expanded.has(entry.id)) {
      fragment.appendChild(buildDetail(entry));
    }
    return fragment;
  }

  function renderRows() {
    const fragment = document.createDocumentFragment();
    for (const entry of state.entries) {
      fragment.appendChild(buildRow(entry));
    }
    els.body.replaceChildren(fragment);
    els.table.hidden = state.entries.length === 0;
    els.emptyState.hidden = state.entries.length > 0 || !state.initialLoaded;
    els.emptyCopy.hidden = Boolean(state.query || state.method);

    if (state.entries.length === 0 && state.initialLoaded) {
      const filtered = Boolean(state.query || state.method);
      els.emptyTitle.textContent = filtered ? "Ничего не найдено" : "Записей пока нет";
      els.emptyText.textContent = filtered
        ? "Попробуйте изменить поисковый запрос или сбросить фильтр по методу."
        : "Отправьте первый вебхук на endpoint — он появится здесь автоматически.";
    }
  }

  function updateSummary() {
    const filtered = Boolean(state.query || state.method);
    if (state.loading && !state.initialLoaded) {
      els.summary.textContent = "Загрузка журнала…";
    } else if (state.loading) {
      els.summary.textContent = "Обновляем выборку…";
    } else if (filtered) {
      els.summary.textContent = "Найдено " + formatNumber(state.total) + " · показано " + formatNumber(state.entries.length);
    } else {
      els.summary.textContent = "Всего " + formatNumber(state.total) + " · новые сверху";
    }

    els.shown.textContent = "Показано " + formatNumber(state.entries.length) +
      (state.total > state.entries.length ? " из " + formatNumber(state.total) : "");
    els.loadMore.hidden = state.loading || state.entries.length === 0 || state.offset >= state.total;

    const parts = [];
    if (state.query) {
      parts.push("Поиск: «" + state.query + "»");
    }
    if (state.method) {
      parts.push("Метод: " + state.method);
    }
    if (parts.length) {
      els.activeFilters.hidden = false;
      els.activeFiltersText.textContent = parts.join(" · ");
    } else {
      els.activeFilters.hidden = true;
    }
  }

  function updatePauseUi() {
    els.pause.setAttribute("aria-pressed", state.paused ? "true" : "false");
    els.pauseLabel.textContent = state.paused ? "Продолжить" : "Пауза";
    els.iconPause.hidden = state.paused;
    els.iconPlay.hidden = !state.paused;
    els.pauseCount.hidden = !state.paused || state.pending.length === 0;
    els.pauseCount.textContent = String(state.pending.length);
    els.pause.title = state.paused
      ? "Показать накопленные записи"
      : "Приостановить обновление таблицы";
  }

  function render() {
    renderRows();
    updateSummary();
    updatePauseUi();
  }

  function updateStatsView() {
    els.statTotal.textContent = formatNumber(state.allTotal || state.total);
    els.statLoaded.textContent = formatNumber(state.loaded);
    if (state.logFile) {
      els.logFile.textContent = state.logFile;
      els.logFile.title = state.logFile;
    }
  }

  // ------------------------------------------------------------------------
  // API loading
  // ------------------------------------------------------------------------

  function handleApiError(error) {
    if (error.status === 401) {
      if (!state.authRedirecting) {
        state.authRedirecting = true;
        toast("Сессия истекла. Войдите снова.", "error");
        setTimeout(function () {
          location.replace("login.html");
        }, 600);
      }
      return;
    }
    if (error.status === 0) {
      toast(error.message, "error");
      return;
    }
    toast(error.message || "Ошибка запроса", "error");
  }

  async function loadLogs(options) {
    const reset = Boolean(options && options.reset);
    if (state.loading) {
      if (reset) {
        state.reloadQueued = true;
      }
      return;
    }
    state.loading = true;
    const offset = reset ? 0 : state.offset;
    const params = new URLSearchParams();
    params.set("limit", String(state.limit));
    params.set("offset", String(offset));
    if (state.query) {
      params.set("q", state.query);
    }
    if (state.method) {
      params.set("method", state.method);
    }
    updateSummary();

    try {
      const data = await API.request("/api/logs?" + params.toString());
      const incoming = Array.isArray(data.entries) ? data.entries : [];
      if (reset) {
        state.entries = incoming.slice();
        state.expanded.clear();
        state.freshIds.clear();
      } else {
        const known = new Set(state.entries.map(function (entry) { return entry.id; }));
        for (const entry of incoming) {
          if (!known.has(entry.id)) {
            state.entries.push(entry);
          }
        }
      }
      sortNewestFirst();
      state.offset = offset + incoming.length;
      state.total = Number(data.total) || 0;
      state.allTotal = Number(data.all_total) || state.total;
      state.loaded = Number(data.loaded) || 0;
      state.hasMore = Boolean(data.has_more);
      state.initialLoaded = true;
      updateStatsView();
    } catch (error) {
      state.initialLoaded = true;
      handleApiError(error);
    } finally {
      state.loading = false;
      render();
      if (state.reloadQueued) {
        state.reloadQueued = false;
        loadLogs({ reset: true });
      }
    }
  }

  async function loadStats(silent) {
    try {
      const data = await API.request("/api/stats");
      state.allTotal = Number(data.total) || 0;
      state.loaded = Number(data.loaded) || 0;
      state.logFile = data.log_file || "";
      els.statClients.textContent = formatNumber(data.websocket_clients);
      els.statUptime.textContent = formatUptime(data.uptime_seconds);
      if (data.version) {
        els.version.textContent = "v" + data.version;
      }
      updateStatsView();
    } catch (error) {
      if (error.status === 401) {
        handleApiError(error);
      } else if (!silent) {
        handleApiError(error);
      }
    }
  }

  // ------------------------------------------------------------------------
  // WebSocket live stream
  // ------------------------------------------------------------------------

  function setConnection(stateName, text) {
    els.connectionPill.dataset.state = stateName;
    els.connectionText.textContent = text;
  }

  function scheduleReconnect() {
    if (state.reconnectTimer || state.intentionalClose) {
      return;
    }
    const delay = state.reconnectDelay;
    state.reconnectTimer = setTimeout(function () {
      state.reconnectTimer = null;
      connectWebSocket();
    }, delay);
    state.reconnectDelay = Math.min(Math.round(state.reconnectDelay * 1.7), 15000);
  }

  function connectWebSocket() {
    if (state.intentionalClose || !API.getToken()) {
      return;
    }
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    setConnection("connecting", "Подключение…");
    let socket;
    try {
      socket = new WebSocket(API.webSocketUrl(), API.webSocketProtocols());
    } catch (error) {
      setConnection("offline", "Нет подключения");
      scheduleReconnect();
      return;
    }
    state.ws = socket;

    socket.addEventListener("open", function () {
      state.reconnectDelay = 1000;
      setConnection("live", "В эфире");
      loadStats(true);
    });

    socket.addEventListener("message", function (event) {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      if (payload.type === "snapshot") {
        mergeSnapshot(payload.entries);
      } else if (payload.type === "webhook" && payload.entry) {
        handleIncoming(payload.entry);
      } else if (payload.type === "cleared") {
        handleCleared();
      }
    });

    socket.addEventListener("close", function (event) {
      if (state.ws === socket) {
        state.ws = null;
      }
      if (state.intentionalClose) {
        return;
      }
      if (event.code === 1008) {
        setConnection("offline", "Доступ отозван");
        if (!state.authRedirecting) {
          state.authRedirecting = true;
          API.clearSession();
          toast("Сессия недействительна. Войдите снова.", "error");
          setTimeout(function () {
            location.replace("login.html");
          }, 800);
        }
        return;
      }
      setConnection("offline", "Переподключение…");
      scheduleReconnect();
    });
  }

  function mergeSnapshot(entries) {
    if (!Array.isArray(entries) || entries.length === 0) {
      return;
    }
    const known = new Set(state.entries.map(function (entry) { return entry.id; }));
    let added = 0;
    for (const entry of entries) {
      if (known.has(entry.id) || !matchesFilters(entry)) {
        continue;
      }
      known.add(entry.id);
      state.entries.push(entry);
      state.total += 1;
      state.offset += 1;
      state.loaded += 1;
      markFresh(entry.id);
      added += 1;
    }
    if (added) {
      sortNewestFirst();
      render();
      updateStatsView();
    }
  }

  function addEntry(entry, withRender) {
    if (!entry || state.entries.some(function (current) { return current.id === entry.id; })) {
      return false;
    }
    state.entries.unshift(entry);
    state.total += 1;
    state.offset += 1;
    state.loaded += 1;
    markFresh(entry.id);
    if (withRender !== false) {
      render();
      updateStatsView();
    }
    return true;
  }

  function handleIncoming(entry) {
    if (!matchesFilters(entry)) {
      return;
    }
    if (state.paused) {
      if (!state.pending.some(function (current) { return current.id === entry.id; })) {
        state.pending.unshift(entry);
        updatePauseUi();
      }
      return;
    }
    addEntry(entry, true);
  }

  function flushPending() {
    if (!state.pending.length) {
      return;
    }
    const pending = state.pending.slice().sort(function (a, b) {
      return Number(a.id) - Number(b.id);
    });
    state.pending = [];
    for (const entry of pending) {
      addEntry(entry, false);
    }
    render();
    updateStatsView();
  }

  function handleCleared() {
    state.entries = [];
    state.pending = [];
    state.expanded.clear();
    state.freshIds.clear();
    state.total = 0;
    state.allTotal = 0;
    state.loaded = 0;
    state.offset = 0;
    state.hasMore = false;
    render();
    updateStatsView();
  }

  // ------------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------------

  function toast(message, type) {
    const kind = type || "info";
    const stack = els.toastStack;
    while (stack.children.length >= 3) {
      stack.removeChild(stack.firstElementChild);
    }
    const item = element("div", "toast toast--" + kind);
    const icon = element("span", "toast__icon", kind === "success" ? "✓" : kind === "error" ? "!" : "i");
    const text = element("span", "toast__text", message);
    item.appendChild(icon);
    item.appendChild(text);
    stack.appendChild(item);
    setTimeout(function () {
      item.classList.add("is-leaving");
      setTimeout(function () {
        item.remove();
      }, 220);
    }, 3800);
  }

  async function copyText(text, successMessage) {
    if (!text) {
      toast("Нечего копировать", "info");
      return;
    }
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        const copied = document.execCommand("copy");
        area.remove();
        if (!copied) {
          throw new Error("copy failed");
        }
      }
      toast(successMessage || "Скопировано", "success");
    } catch (error) {
      toast("Не удалось скопировать. Скопируйте текст вручную.", "error");
    }
  }

  function scheduleSearch() {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(function () {
      state.pending = [];
      loadLogs({ reset: true });
    }, 320);
  }

  function clearFilters() {
    els.search.value = "";
    els.method.value = "";
    state.query = "";
    state.method = "";
    state.pending = [];
    loadLogs({ reset: true });
  }

  async function clearJournal() {
    const confirmed = window.confirm(
      "Удалить все записи журнала? JSONL-файл будет очищен, это действие нельзя отменить."
    );
    if (!confirmed) {
      return;
    }
    const button = document.getElementById("clear-button");
    button.disabled = true;
    try {
      await API.request("/api/logs", { method: "DELETE" });
      handleCleared();
      toast("Журнал очищен", "success");
      loadStats(true);
    } catch (error) {
      handleApiError(error);
    } finally {
      button.disabled = false;
    }
  }

  function exportJournal() {
    if (!state.entries.length) {
      toast("В журнале нет записей для экспорта", "info");
      return;
    }
    const payload = {
      exported_at: new Date().toISOString(),
      api: apiBase,
      total_in_filter: state.total,
      entries: state.entries
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    link.href = url;
    link.download = "webhooker-logs-" + stamp + ".json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
    toast("Экспортировано записей: " + state.entries.length, "success");
  }

  function logout() {
    state.intentionalClose = true;
    if (state.ws) {
      state.ws.close();
    }
    clearTimeout(state.statsTimer);
    API.logout();
    location.replace("login.html");
  }

  // ------------------------------------------------------------------------
  // Event wiring
  // ------------------------------------------------------------------------

  els.body.addEventListener("click", function (event) {
    const row = event.target.closest("tr.log-row");
    if (!row) {
      return;
    }
    const id = Number(row.dataset.id);
    if (!Number.isFinite(id)) {
      return;
    }
    if (state.expanded.has(id)) {
      state.expanded.delete(id);
    } else {
      state.expanded.add(id);
    }
    renderRows();
  });

  els.search.addEventListener("input", function () {
    state.query = els.search.value.trim();
    updateSummary();
    scheduleSearch();
  });

  els.search.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && els.search.value) {
      event.preventDefault();
      els.search.value = "";
      state.query = "";
      updateSummary();
      state.pending = [];
      loadLogs({ reset: true });
    }
  });

  els.method.addEventListener("change", function () {
    state.method = els.method.value;
    state.pending = [];
    loadLogs({ reset: true });
  });

  els.resetFilters.addEventListener("click", clearFilters);

  els.pause.addEventListener("click", function () {
    state.paused = !state.paused;
    if (!state.paused) {
      flushPending();
    }
    updatePauseUi();
  });

  els.loadMore.addEventListener("click", function () {
    loadLogs({ reset: false });
  });

  els.emptyCopy.addEventListener("click", function () {
    copyText(webhookUrl, "Endpoint скопирован");
  });

  document.getElementById("copy-endpoint").addEventListener("click", function () {
    copyText(webhookUrl, "Endpoint скопирован");
  });
  document.getElementById("copy-endpoint-inline").addEventListener("click", function () {
    copyText(webhookUrl, "Endpoint скопирован");
  });
  document.getElementById("export-button").addEventListener("click", exportJournal);
  document.getElementById("clear-button").addEventListener("click", clearJournal);
  document.getElementById("logout-button").addEventListener("click", logout);
  els.refreshStats.addEventListener("click", function () {
    loadStats(false);
    toast("Статистика обновлена", "info");
  });

  document.addEventListener("keydown", function (event) {
    const target = event.target;
    const editable = target && (
      target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable
    );
    if (event.key === "/" && !editable) {
      event.preventDefault();
      els.search.focus();
    }
  });

  window.addEventListener("online", function () {
    if (!state.ws || state.ws.readyState === WebSocket.CLOSED) {
      connectWebSocket();
    }
  });

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && (!state.ws || state.ws.readyState === WebSocket.CLOSED)) {
      connectWebSocket();
    }
  });

  window.addEventListener("beforeunload", function () {
    state.intentionalClose = true;
    if (state.ws) {
      state.ws.close();
    }
  });

  window.addEventListener("pageshow", function (event) {
    if (event.persisted) {
      state.intentionalClose = false;
      connectWebSocket();
    }
  });

  // ------------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------------

  render();
  updateStatsView();
  setConnection("connecting", "Подключение…");
  loadLogs({ reset: true }).then(function () {
    connectWebSocket();
  });
  loadStats(true);
  state.statsTimer = setInterval(function () {
    loadStats(true);
  }, 30000);
})();
