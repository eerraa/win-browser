import { ANALYSIS_LIMITS } from '../../shared/analysis/contract.mjs';
import { maskCompleteJson } from '../common/redact.mjs';
import { exportUrl } from './evidence.mjs';
import { DEVTOOLS_LIMITS } from './limits.mjs';

function frameEvidence(frame, bodies) {
  const row = { direction: frame.dir, opcode: frame.op, recordedBytes: frame.sz ?? null };
  if (!bodies) return row;
  if (frame.op !== 1) return { ...row, omitted: 'opcode' };
  if (frame.sz === undefined) return { ...row, omitted: 'unavailable' };
  if (frame.sz > DEVTOOLS_LIMITS.wsFrameChars) return { ...row, omitted: 'too-large' };
  if (!/^\s*[[{]/.test(frame.data)) return { ...row, omitted: 'unstructured' };
  const json = maskCompleteJson(frame.data, DEVTOOLS_LIMITS.wsFrameChars);
  if (json.body === undefined) return { ...row, omitted: json.omitted };
  row.text = json.body;
  return row;
}

export function socketEvidence(entry, bodies) {
  const url = exportUrl(entry.url, ['ws:', 'wss:']);
  if (!url) return;
  const ws = entry.ws;
  const frames = ws.frames.slice(-ANALYSIS_LIMITS.framesPerConnection).map(frame => frameEvidence(frame, bodies));
  return { url, createdAt: entry.wall, openedAt: ws.openedAt ?? null, closedAt: ws.closedAt ?? null,
    state: entry.st, closeError: ws.closeError, sent: ws.sent, received: ws.recv, frames,
    omittedFrames: ws.dropped + ws.frames.length - frames.length };
}

export function socketView(socket, bodies) {
  return bodies ? socket : { ...socket, frames: socket.frames.map(({ text, ...meta }) => meta) };
}
