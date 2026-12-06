export const DEVTOOLS_LIMITS = Object.freeze({
  console: 500, network: 1000, rows: 30, maxRows: 100, chars: 8192, maxChars: 65536,
  message: 300, url: 200, storedURL: 2000, header: 256, headerBytes: 2048, requestBody: 2048,
  wsFrames: 50, wsFrameChars: 512,
  stack: 3, privateWindows: 32, frozenKeys: 5000, styleSheets: 2000, rules: 8, declarations: 200, listeners: 20,
  // Network.enable buffers per page: the main session first, then each
  // iframe or worker session, until the page total is spent.
  totalBuffer: 10 * 1024 * 1024, mainBuffer: 6 * 1024 * 1024, sessionBuffer: 1024 * 1024,
  resourceBuffer: 1024 * 1024, postData: 65536, jsonParse: 1024 * 1024,
  discardEvery: 200, evaluationMs: 2000, commandMs: 5000, enableMs: 2000, flushMs: 1000,
});

export const compact = object => Object.fromEntries(Object.entries(object)
  .filter(([, value]) => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && !value.length)));

export const sessionKey = sessionId => sessionId ?? '';

export const firstLine = text => String(text ?? '').split('\n', 1)[0];
