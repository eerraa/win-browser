import { fileURLToPath } from 'node:url';

const binary = process.platform === 'win32' ? 'electron.exe' : 'electron';
export const electronExecutable = fileURLToPath(new URL(`../../node_modules/electron/dist/${binary}`, import.meta.url));
