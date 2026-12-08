import { placeWindowBehind } from '../common/window-placement.mjs';
import { fail } from '../../shared/contract.mjs';

function installPlacement(expectedNonce) {
  if (!expectedNonce || Services.env.get('WB_LAUNCH_NONCE') !== expectedNonce) return false;
  const { ctypes } = ChromeUtils.importESModule('resource://gre/modules/ctypes.sys.mjs');
  const library = ctypes.open('user32.dll');
  const visible = library.declare('IsWindowVisible', ctypes.winapi_abi, ctypes.int, ctypes.voidptr_t);
  const foreground = library.declare('GetForegroundWindow', ctypes.winapi_abi, ctypes.voidptr_t);
  const position = library.declare('SetWindowPos', ctypes.winapi_abi, ctypes.int, ctypes.voidptr_t,
    ctypes.voidptr_t, ctypes.int, ctypes.int, ctypes.int, ctypes.int, ctypes.unsigned_int);
  const noMove = 0x0002, noSize = 0x0001, noActivate = 0x0010, show = 0x0040, noOwnerZOrder = 0x0200;
  const bottom = ctypes.voidptr_t(1);
  const placed = new WeakSet();
  Services.obs.addObserver(doc => {
    if (doc.documentURI !== 'chrome://browser/content/browser.xhtml') return;
    const win = doc.defaultView;
    if (!win || win.closed || win !== win.top || placed.has(win)) return;
    placed.add(win);
    try {
      const handle = win.docShell.treeOwner.QueryInterface(Ci.nsIBaseWindow).nativeHandle;
      if (/^0x[0-9a-f]+$/i.test(handle)) {
        const hwnd = ctypes.voidptr_t(ctypes.UInt64(handle));
        if (!hwnd.isNull() && hwnd.toString() !== foreground().toString()) {
          const chrome = win.wrappedJSObject ?? win;
          const focus = chrome.focus;
          if (typeof focus !== 'function') throw new Error('Firefox chrome focus is unavailable');
          const focusIfForeground = function (...args) {
            if (hwnd.toString() === foreground().toString()) return focus.apply(this, args);
          };
          chrome.focus = focusIfForeground;
          if (chrome.focus !== focusIfForeground) throw new Error('Firefox chrome focus guard was not installed');
          const flags = noMove | noSize | noActivate | noOwnerZOrder | (visible(hwnd) ? 0 : show);
          if (position(hwnd, bottom, 0, 0, 0, 0, flags) && hwnd.toString() !== foreground().toString()) return;
        }
      }
    } catch {}
    win.close();
  }, 'document-element-inserted');
  return true;
}

export async function enableBackgroundWindows(rdp, nonce) {
  const installed = await rdp.chromeEval(`(${installPlacement.toString()})(${JSON.stringify(nonce)})`);
  if (installed !== true) throw new Error('Could not configure background placement for this Firefox process');
}
function findMinimizedWindow(expectedNonce, browserId) {
  if (!expectedNonce || Services.env.get('WB_LAUNCH_NONCE') !== expectedNonce) return '';
  for (const win of Services.wm.getEnumerator('navigator:browser')) {
    if (win.closed || !win.gBrowser?.browsers.some(browser => String(browser.browserId) === browserId)) continue;
    if (win.windowState !== win.STATE_MINIMIZED) return 'visible';
    const handle = win.docShell.treeOwner.QueryInterface(Ci.nsIBaseWindow).nativeHandle;
    return `${handle}:${Services.appinfo.processID}`;
  }
  return '';
}

export async function restoreBackgroundWindow(page, helperPath, check) {
  const frameId = page.driver.rootFrame()?.frameId;
  const browserId = /^mainframe-([1-9][0-9]*)$/.exec(frameId)?.[1];
  const { rdp, proc } = page.runtime;
  const nonce = proc?.launchNonce;
  const unavailable = () => fail('PRESENTATION_UNAVAILABLE', 'Could not locate the owned Camoufox window');
  if (!browserId || !rdp || !nonce) unavailable();
  const handle = await rdp.chromeEval(`(${findMinimizedWindow.toString()})(${JSON.stringify(nonce)},${JSON.stringify(browserId)})`);
  check();
  if (page.driver.rootFrame()?.frameId !== frameId) unavailable();
  if (handle === 'visible') return;
  const target = typeof handle === 'string' && /^0x([0-9a-f]+):([1-9][0-9]*)$/i.exec(handle);
  if (!target) unavailable();
  await placeWindowBehind(helperPath, target[1], target[2]).catch(() => {
    fail('PRESENTATION_UNAVAILABLE', 'Windows could not restore the Camoufox window behind the working application');
  });
  check();
}
