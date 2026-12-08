export function configureBrowserIdentity(app) {
  app.userAgentFallback = app.userAgentFallback
    .replace(/ (?:IndependentWindowsBrowser|Electron)\/\S+/g, '');
}
