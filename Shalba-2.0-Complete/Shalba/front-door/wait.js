// Waits here until the Shalba server really answers, then opens it.
(async () => {
  const app = window.SHALBA_APP;
  const status = document.getElementById('status');
  if (app.includes('YOUR-APP')) { status.textContent = 'Setup needed: add your app address in config.js.'; return; }
  for (let tries = 0; ; tries += 1) {
    try {
      // The host's own waiting page cannot pass this check, so nobody is sent to it.
      const reply = await fetch(`${app}/api/ping`, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      if ((await reply.json()).shalba) break;
    } catch { /* still asleep */ }
    if (tries > 5) status.textContent = 'Almost there…';
    if (tries > 30) status.textContent = 'Taking longer than usual. Leave this open and it will keep trying.';
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  location.replace(app + location.pathname.replace(/index\.html$/, '') + location.search + location.hash);
})();
