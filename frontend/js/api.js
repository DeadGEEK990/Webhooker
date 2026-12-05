/* Shared API/session helpers. No build step, no external dependencies. */
(function () {
  "use strict";

  const STORAGE = {
    token: "webhooker.token",
    expiresAt: "webhooker.expiresAt",
    login: "webhooker.login",
    apiBase: "webhooker.apiBase"
  };

  class ApiError extends Error {
    constructor(message, status) {
      super(message);
      this.name = "ApiError";
      this.status = status;
    }
  }

  function normalizeApiBase(value) {
    let base = String(value || "").trim().replace(/\/+$/, "");
    if (!base) {
      return "";
    }
    if (!/^https?:\/\//i.test(base)) {
      base = "http://" + base;
    }
    let parsed;
    try {
      parsed = new URL(base);
    } catch (error) {
      throw new ApiError("Некорректный адрес API. Пример: http://127.0.0.1:8000", 0);
    }
    if (!parsed.hostname) {
      throw new ApiError("В адресе API отсутствует имя хоста.", 0);
    }
    return parsed.toString().replace(/\/+$/, "");
  }

  function defaultApiBase() {
    if (location.protocol === "http:" || location.protocol === "https:") {
      return location.protocol + "//" + location.hostname + ":8000";
    }
    return "http://127.0.0.1:8000";
  }

  function getApiBase() {
    const saved = localStorage.getItem(STORAGE.apiBase);
    if (saved) {
      try {
        return normalizeApiBase(saved);
      } catch (error) {
        localStorage.removeItem(STORAGE.apiBase);
      }
    }
    const configured = window.WEBHOOKER_CONFIG && window.WEBHOOKER_CONFIG.apiBase;
    if (configured) {
      try {
        return normalizeApiBase(configured);
      } catch (error) {
        console.warn("WEBHOOKER_CONFIG.apiBase is invalid:", error);
      }
    }
    return defaultApiBase();
  }

  function setApiBase(value) {
    const normalized = normalizeApiBase(value);
    if (!normalized) {
      localStorage.removeItem(STORAGE.apiBase);
      return getApiBase();
    }
    localStorage.setItem(STORAGE.apiBase, normalized);
    return normalized;
  }

  function apiUrl(path) {
    return getApiBase() + (path.startsWith("/") ? path : "/" + path);
  }

  function getToken() {
    const token = localStorage.getItem(STORAGE.token);
    if (!token) {
      return null;
    }
    const expiresAt = Number(localStorage.getItem(STORAGE.expiresAt) || 0);
    if (expiresAt && Date.now() >= expiresAt - 3000) {
      clearSession();
      return null;
    }
    return token;
  }

  function getLogin() {
    return localStorage.getItem(STORAGE.login) || "";
  }

  function saveSession(data, login) {
    localStorage.setItem(STORAGE.token, data.token);
    localStorage.setItem(STORAGE.login, login || data.login || "");
    if (data.expires_in) {
      localStorage.setItem(STORAGE.expiresAt, String(Date.now() + Number(data.expires_in) * 1000));
    } else {
      localStorage.removeItem(STORAGE.expiresAt);
    }
  }

  function clearSession() {
    localStorage.removeItem(STORAGE.token);
    localStorage.removeItem(STORAGE.expiresAt);
  }

  function requireAuth() {
    if (getToken()) {
      return true;
    }
    location.replace("login.html");
    return false;
  }

  async function request(path, options) {
    const opts = options || {};
    const headers = new Headers(opts.headers || {});
    const token = getToken();
    if (token && !opts.skipAuth) {
      headers.set("Authorization", "Bearer " + token);
    }
    if (opts.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    let response;
    try {
      response = await fetch(apiUrl(path), {
        method: opts.method || "GET",
        headers: headers,
        body: opts.body,
        cache: "no-store",
        credentials: "omit"
      });
    } catch (error) {
      throw new ApiError(
        "Не удалось подключиться к API " + getApiBase() + ". Проверьте, запущен ли бэкенд.",
        0
      );
    }

    const contentType = response.headers.get("content-type") || "";
    let data = null;
    if (contentType.includes("application/json")) {
      try {
        data = await response.json();
      } catch (error) {
        data = null;
      }
    } else {
      data = await response.text();
    }

    if (response.status === 401 && !opts.skipAuth) {
      clearSession();
    }

    if (!response.ok) {
      let message = "Ошибка запроса (" + response.status + ")";
      if (data && typeof data === "object" && data.detail) {
        message = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail);
      } else if (typeof data === "string" && data.trim()) {
        message = data.trim();
      }
      throw new ApiError(message, response.status);
    }

    return data;
  }

  async function login(loginName, password) {
    return request("/api/login", {
      method: "POST",
      skipAuth: true,
      body: JSON.stringify({ login: loginName, password: password })
    });
  }

  async function logout() {
    clearSession();
  }

  function webSocketUrl() {
    const url = new URL(getApiBase());
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = url.pathname.replace(/\/+$/, "") + "/ws/logs";
    url.search = "";
    return url.toString();
  }

  function webSocketProtocols() {
    const token = getToken();
    return token ? ["webhooker", "bearer." + token] : ["webhooker"];
  }

  function webhookUrl() {
    return getApiBase() + "/webhook";
  }

  function formatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) {
      return "—";
    }
    if (value < 1024) {
      return value + " Б";
    }
    const units = ["КБ", "МБ", "ГБ", "ТБ"];
    let size = value / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index += 1;
    }
    return size.toFixed(size >= 10 ? 0 : 1).replace(".", ",") + " " + units[index];
  }

  window.WebhookerAPI = {
    ApiError: ApiError,
    STORAGE: STORAGE,
    apiUrl: apiUrl,
    clearSession: clearSession,
    defaultApiBase: defaultApiBase,
    formatBytes: formatBytes,
    getApiBase: getApiBase,
    getLogin: getLogin,
    getToken: getToken,
    login: login,
    logout: logout,
    normalizeApiBase: normalizeApiBase,
    request: request,
    requireAuth: requireAuth,
    saveSession: saveSession,
    setApiBase: setApiBase,
    webhookUrl: webhookUrl,
    webSocketProtocols: webSocketProtocols,
    webSocketUrl: webSocketUrl
  };
})();
