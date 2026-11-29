(() => {
  "use strict";
  const API = "https://gomez-aviator-collector.onrender.com";
  const TOKEN_KEY = "gomez-aviator-activation-token-v1";
  const screen = document.getElementById("activation-screen");
  const form = document.getElementById("activation-form");
  const input = document.getElementById("activation-code");
  const submit = document.getElementById("activation-submit");
  const feedback = document.getElementById("activation-feedback");
  const toggle = document.getElementById("activation-toggle");
  if (!screen || !form) return;
  const showMessage = (message, success = false) => {
    feedback.textContent = message;
    feedback.classList.toggle("success", success);
  };
  const revealWorkspace = () => {
    screen.hidden = true;
    document.body.classList.add("activation-authorized");
  };
  async function verifySavedSession() {
    const token = sessionStorage.getItem(TOKEN_KEY);
    if (!token) return;
    try {
      const response = await fetch(API + "/api/v1/activation/status", {
        headers: { authorization: "Bearer " + token, accept: "application/json" },
        cache: "no-store", signal: AbortSignal.timeout(10000)
      });
      const data = await response.json();
      if (response.ok && data.active) revealWorkspace();
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch {
      showMessage("Unable to verify your session. Check your connection and try again.");
    }
  }
  toggle.addEventListener("click", () => {
    const reveal = input.type === "password";
    input.type = reveal ? "text" : "password";
    toggle.textContent = reveal ? "HIDE" : "SHOW";
    toggle.setAttribute("aria-label", reveal ? "Hide activation code" : "Show activation code");
  });
  input.addEventListener("input", () => {
    const raw = input.value.toUpperCase().replace(/[^A-F0-9]/g, "").slice(0, 32);
    input.value = raw.match(/.{1,4}/g)?.join("-") || "";
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const code = input.value.replace(/-/g, "").trim();
    if (!/^[A-F0-9]{32}$/.test(code)) {
      showMessage("Enter the complete 32-character activation code.");
      input.focus();
      return;
    }
    submit.disabled = true;
    submit.querySelector("span").textContent = "VERIFYING CODE…";
    showMessage("");
    try {
      const response = await fetch(API + "/api/v1/activation/redeem", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ code }), cache: "no-store", signal: AbortSignal.timeout(15000)
      });
      const data = await response.json();
      if (!response.ok || !data.activated || !data.token) {
        showMessage(data.error || "Activation could not be completed. Try again.");
        return;
      }
      sessionStorage.setItem(TOKEN_KEY, data.token);
      showMessage("Access activated. Opening the research workspace…", true);
      window.setTimeout(revealWorkspace, 450);
    } catch {
      showMessage("The activation service is unavailable. Please try again shortly.");
    } finally {
      submit.disabled = false;
      submit.querySelector("span").textContent = "ACTIVATE ACCOUNT";
    }
  });
  verifySavedSession();
})();