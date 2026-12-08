import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function placeWindowBehind(helperPath, hwnd, pid) {
  await execute(helperPath, ['--place-behind', hwnd, String(pid)], { windowsHide: true, timeout: 3000 });
}
