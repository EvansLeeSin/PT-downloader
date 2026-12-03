// Loaded before styles so saved preferences apply before the first paint.
(() => {
  "use strict";
  const storageKey = "mtd-theme";
  const choices = ["dark", "light", "system"];
  const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
  // Dark is the default; "system" is an explicit opt-in.
  const normalize = (value) => (choices.includes(value) ? value : "dark");
  let preference = "dark";
  try {
    preference = normalize(localStorage.getItem(storageKey));
  } catch {
    // Private browsing and storage restrictions must not prevent startup.
  }
  function syncControls() {
    const group = document.querySelector("#theme-switcher");
    if (!group) return;
    group.dataset.active = preference;
    group.querySelectorAll("[data-theme-value]").forEach((btn) => {
      const active = btn.dataset.themeValue === preference;
      btn.setAttribute("aria-checked", String(active));
      btn.tabIndex = active ? 0 : -1;
    });
  }
  function apply(instant = false) {
    const root = document.documentElement;
    if (instant) root.classList.add("theme-switching");
    root.dataset.theme =
      preference === "system"
        ? systemTheme.matches
          ? "dark"
          : "light"
        : preference;
    syncControls();
    if (instant) {
      void getComputedStyle(root).color;
      root.classList.remove("theme-switching");
    }
  }
  function select(next) {
    preference = normalize(next);
    try {
      localStorage.setItem(storageKey, preference);
    } catch {
      // Keep the choice for this page when persistent storage is unavailable.
    }
    apply(true);
  }
  apply();
  systemTheme.addEventListener("change", () => apply(true));
  window.addEventListener("storage", (event) => {
    if (event.key === storageKey || event.key === null) {
      preference = normalize(event.newValue);
      apply(true);
    }
  });
  document.addEventListener("DOMContentLoaded", () => {
    const group = document.querySelector("#theme-switcher");
    if (!group) return;
    syncControls();
    group.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-theme-value]");
      if (btn) select(btn.dataset.themeValue);
    });
    group.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
        return;
      const buttons = [...group.querySelectorAll("[data-theme-value]")];
      const current = buttons.findIndex(
        (btn) => btn.dataset.themeValue === preference,
      );
      let index = current;
      if (event.key === "ArrowRight") index = (current + 1) % buttons.length;
      else if (event.key === "ArrowLeft")
        index = (current - 1 + buttons.length) % buttons.length;
      else if (event.key === "Home") index = 0;
      else if (event.key === "End") index = buttons.length - 1;
      event.preventDefault();
      select(buttons[index].dataset.themeValue);
      buttons[index].focus();
    });
  });
})();
