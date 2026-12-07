function installPlacement(expectedNonce) {
  if (!expectedNonce || Services.env.get('WB_LAUNCH_NONCE') !== expectedNonce) return false;
  const { ctypes } = ChromeUtils.importESModule('resource://gre/modules/ctypes.sys.mjs');
  const library = ctypes.open('user32.dll');
  const visible = library.declare('IsWindowVisible', ctypes.winapi_abi, ctypes.int, ctypes.voidptr_t);
  const position = library.declare('SetWindowPos', ctypes.winapi_abi, ctypes.int, ctypes.voidptr_t,
    ctypes.voidptr_t, ctypes.int, ctypes.int, ctypes.int, ctypes.int, ctypes.unsigned_int);
  const noMove = 0x0002, noSize = 0x0001, noActivate = 0x0010, show = 0x0040, noOwnerZOrder = 0x0200;
  const bottom = ctypes.voidptr_t(1);
  const placed = new WeakSet();
  Services.obs.addObserver(doc => {
    if (doc.documentURI !== 'chrome://browser/content/browser.xhtml') return;
    const win = doc.defaultView;
    if (!win || win !== win.top || placed.has(win.browsingContext)) return;
    placed.add(win.browsingContext);
    const handle = win.docShell.treeOwner.QueryInterface(Ci.nsIBaseWindow).nativeHandle;
    if (!handle || !/^0x[0-9a-f]+$/i.test(handle)) return;
    const hwnd = ctypes.voidptr_t(ctypes.UInt64(handle));
    if (!hwnd.isNull() && !visible(hwnd)) position(hwnd, bottom, 0, 0, 0, 0, noMove | noSize | noActivate | noOwnerZOrder | show);
  }, 'document-element-inserted');
  return true;
}

export async function enableBackgroundWindows(rdp, nonce) {
  const installed = await rdp.chromeEval(`(${installPlacement.toString()})(${JSON.stringify(nonce)})`);
  if (installed !== true) throw new Error('Could not configure background placement for this Firefox process');
}
