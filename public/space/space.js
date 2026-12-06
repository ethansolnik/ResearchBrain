// Deep links into the Space view: /space/#q=<text> searches titles and selects the matches,
// so "Show in space" on a paper page lands on that paper with its nearest neighbours listed.
(function () {
  const q = new URLSearchParams(location.hash.slice(1)).get('q');
  if (!q) return;
  let tries = 0;
  const t = setInterval(() => {
    const box = document.querySelector('vz-projector-inspector-panel #search-box');
    const pi = box && box.querySelector('paper-input');
    const ready = /Points:\s*\d/.test(document.body.innerText || '');
    if (pi && ready) {
      clearInterval(t);
      // give the metadata a moment to attach, then run the panel's own search (vz-projector-input.onTextChanged)
      setTimeout(() => { pi.value = q; if (box.onTextChanged) box.onTextChanged(); else pi.dispatchEvent(new Event('input', { bubbles: true })); }, 1500);
    } else if (++tries > 160) clearInterval(t);
  }, 250);
})();
