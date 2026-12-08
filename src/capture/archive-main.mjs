import { sessionFile } from './archive.mjs';

async function run() {
  const args = process.argv.slice(2);
  if (args.length !== 3 || process.stdin.isTTY) throw new Error('Expected a piped password');
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 1026) throw new Error('Invalid password input');
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks);
  for (const chunk of chunks) chunk.fill(0);
  let end = input.length;
  if (input[end - 1] === 10) end--;
  if (input[end - 1] === 13) end--;
  try {
    const password = input.subarray(0, end);
    if (end > 1024 || password.includes(10) || password.includes(13)) throw new Error('Expected one password line');
    await sessionFile(...args, password);
  } finally {
    input.fill(0);
  }
}

run().catch(() => {
  process.stderr.write('Session archive failed. Use --archive seal|open <input> <new-output> with a password line on stdin. Check the password, format, size and destination.\n');
  process.exitCode = 1;
});
