// The tile's only script. Live signals and edits both arrive through `window.tile` (the host calls it
// over the DevTools protocol), so the page needs no network, not even a local socket.
(() => {
  const LABELS = { speaking: "Hex - speaking", thinking: "Hex - thinking", listening: "Hex - listening (local only)" };
  const root = document.documentElement;
  const signal = { loud: 0, state: "listening", captions: [] };
  let defaultBody = "";

  // Fill the bound elements from the signals. Text is only written when it changed, so a morph that keeps
  // an element keeps its state, and a steady signal does not touch the DOM.
  function bind() {
    for (const el of document.querySelectorAll('[data-bind="status"]')) {
      const label = LABELS[signal.state] ?? signal.state;
      if (el.textContent !== label) el.textContent = label;
    }
    const lines = signal.captions.slice(-2).map((l) => (l.length > 62 ? `${l.slice(0, 59)}...` : l));
    const key = JSON.stringify(lines);
    for (const el of document.querySelectorAll('[data-bind="captions"]')) {
      if (el.dataset.key === key && el.childElementCount === lines.length) continue;
      el.replaceChildren(...lines.map((l) => Object.assign(document.createElement("div"), { className: "cap", textContent: l })));
      el.dataset.key = key;
    }
  }

  document.addEventListener("DOMContentLoaded", () => { defaultBody = document.body.innerHTML; bind(); });

  window.tile = {
    /** Merge new signals: loudness and state go to <html>, captions and status text to the bound elements. */
    signals(s) {
      Object.assign(signal, s);
      root.style.setProperty("--loud", String(Math.max(0, Math.min(1, signal.loud)).toFixed(3)));
      root.dataset.state = signal.state;
      bind();
    },
    html: () => document.body.innerHTML,
    defaultBody: () => defaultBody,
    /** Morph the whole body into `html`: elements that stay keep their state and their transitions run. */
    morphBody(html) {
      Idiomorph.morph(document.body, html, { morphStyle: "innerHTML" });
      bind();
      return true;
    },
    /** Morph one element, by id, into `html`. False when no element has that id. */
    morphElement(id, html) {
      const el = document.getElementById(id);
      if (!el) return false;
      Idiomorph.morph(el, html, { morphStyle: "outerHTML" });
      bind();
      return true;
    },
  };
})();
