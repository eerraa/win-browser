import { placeWindowBehind as placeNativeWindowBehind } from '../common/window-placement.mjs';

export async function placeWindowBehind(frame, helperPath) {
  const hwnd = frame.getNativeWindowHandle().readBigUInt64LE().toString(16);
  await placeNativeWindowBehind(helperPath, hwnd, process.pid);
}
