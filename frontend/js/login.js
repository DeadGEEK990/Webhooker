/* Login page controller. */
(function () {
  "use strict";

  const API = window.WebhookerAPI;
  if (!API) {
    return;
  }

  const form = document.getElementById("login-form");
  const loginInput = document.getElementById("login");
  const passwordInput = document.getElementById("password");
  const apiInput = document.getElementById("api-base");
  const apiHint = document.getElementById("api-hint");
  const errorBox = document.getElementById("form-error");
  const errorText = document.getElementById("form-error-text");
  const submitButton = document.getElementById("login-button");
  const passwordToggle = document.getElementById("password-toggle");
  const eyeOpen = passwordToggle.querySelector(".icon-eye");
  const eyeClosed = passwordToggle.querySelector(".icon-eye-off");

  const rememberedLogin = API.getLogin();
  if (rememberedLogin) {
    loginInput.value = rememberedLogin;
  }

  function currentBase() {
    try {
      return API.getApiBase();
    } catch (error) {
      return API.defaultApiBase();
    }
  }

  const initialBase = currentBase();
  apiInput.value = initialBase;
  apiHint.textContent = initialBase;

  // If a token exists, the viewer decides whether it is still accepted by the
  // backend and sends the user back here if it is not.
  if (API.getToken()) {
    location.replace("index.html");
    return;
  }

  function showError(message) {
    errorText.textContent = message;
    errorBox.hidden = false;
  }

  function hideError() {
    errorBox.hidden = true;
  }

  function setLoading(isLoading) {
    submitButton.disabled = isLoading;
    submitButton.classList.toggle("is-loading", isLoading);
    submitButton.querySelector(".button__label").textContent = isLoading ? "Проверяем…" : "Открыть журнал";
    submitButton.querySelector(".button__spinner").hidden = !isLoading;
    submitButton.querySelector(".button__arrow").hidden = isLoading;
    form.setAttribute("aria-busy", isLoading ? "true" : "false");
  }

  passwordToggle.addEventListener("click", function () {
    const isHidden = passwordInput.type === "password";
    passwordInput.type = isHidden ? "text" : "password";
    passwordToggle.setAttribute("aria-label", isHidden ? "Скрыть пароль" : "Показать пароль");
    passwordToggle.setAttribute("aria-pressed", isHidden ? "true" : "false");
    eyeOpen.hidden = isHidden;
    eyeClosed.hidden = !isHidden;
    passwordInput.focus();
  });

  loginInput.addEventListener("input", hideError);
  passwordInput.addEventListener("input", hideError);

  apiInput.addEventListener("change", function () {
    try {
      const normalized = API.setApiBase(apiInput.value);
      apiInput.value = normalized;
      apiHint.textContent = normalized;
      hideError();
    } catch (error) {
      showError(error.message);
    }
  });

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    hideError();

    const loginName = loginInput.value.trim();
    const password = passwordInput.value;
    if (!loginName || !password) {
      showError("Введите логин и пароль.");
      (!loginName ? loginInput : passwordInput).focus();
      return;
    }

    let base;
    try {
      base = API.setApiBase(apiInput.value || currentBase());
      apiInput.value = base;
      apiHint.textContent = base;
    } catch (error) {
      showError(error.message);
      apiInput.focus();
      return;
    }

    setLoading(true);
    try {
      const data = await API.login(loginName, password);
      API.saveSession(data, loginName);
      location.replace("index.html");
    } catch (error) {
      if (error.status === 401) {
        showError("Неверный логин или пароль.");
        passwordInput.select();
      } else if (error.status === 0) {
        showError("API недоступен по адресу " + base + ". Проверьте адрес и запущен ли бэкенд.");
        apiInput.focus();
      } else {
        showError(error.message || "Не удалось выполнить вход.");
      }
      setLoading(false);
    }
  });
})();
