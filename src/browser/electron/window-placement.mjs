import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function placeHiddenWindow(frame, helperPath) {
  const hwnd = frame.getNativeWindowHandle().readBigUInt64LE().toString(16);
  await execute(helperPath, ['--place-behind', hwnd, String(process.pid)], { windowsHide: true, timeout: 3000 });
}
