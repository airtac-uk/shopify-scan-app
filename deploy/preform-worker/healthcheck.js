fetch(`http://127.0.0.1:${process.env.PORT || 10000}/healthz`, { signal: AbortSignal.timeout(4000) })
  .then(async (response) => {
    await response.body?.cancel();
    process.exitCode = response.ok ? 0 : 1;
  })
  .catch(() => { process.exitCode = 1; });
