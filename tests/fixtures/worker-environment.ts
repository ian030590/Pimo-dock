process.once('message', () => {
  process.send?.({ ok: true, result: { masterKeyConfigured: Object.hasOwn(process.env, 'PM_MASTER_KEY_FILE') } });
});
