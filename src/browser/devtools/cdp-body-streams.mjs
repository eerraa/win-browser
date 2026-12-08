import { base64Entity, inspectResponseEntity, responseEntityLength } from './inspection-entity.mjs';
import { entitySource } from './inspection-source.mjs';
import { DEVTOOLS_LIMITS as L } from './limits.mjs';

const MAX_STREAMS = 4;
const MAX_CHUNKS = 4096;
const sources = new WeakMap();
const keyOf = (attachment, requestId) => `${attachment}:${requestId}`;

function eligible(entry) {
  return entry.m !== 'HEAD' && (entry.s >= 200 && entry.s < 300 || entry.s >= 400 && entry.s <= 599)
    && ![204, 205, 206].includes(entry.s) && !entry.c && entry.inspectionResponseHeaders?.status !== 304;
}

export function streamedEntity(entry) {
  return eligible(entry) ? sources.get(entry) : undefined;
}

export class CdpBodyStreams {
  #commands = new Map();
  #streams = new Map();
  #earlyData = new WeakSet();
  #isCurrent;

  constructor(isCurrent) {
    this.#isCurrent = isCurrent;
  }

  attach(attachment, open) {
    if (open) this.#commands.set(attachment, open);
  }

  detach(attachment) {
    this.#commands.delete(attachment);
    for (const [key, stream] of this.#streams) {
      if (stream.entry.attachmentId === attachment) this.#remove(key, stream);
    }
  }

  open(entry, attachment) {
    const open = this.#commands.get(attachment);
    if (!open || this.#streams.size >= MAX_STREAMS || entry.attachmentId !== attachment || this.#earlyData.has(entry)
      || !eligible(entry) || responseEntityLength(entry.resHeaders) > L.resourceBuffer) return;
    const key = keyOf(attachment, entry.requestId);
    if (this.#streams.has(key)) return;
    const stream = { entry, finished: false, payload: { prefix: 0, bytes: 0, chunks: [], buffered: undefined } };
    this.#streams.set(key, stream);
    void this.#start(open, key, stream);
  }

  async #start(open, key, stream) {
    try {
      const reply = await open(stream.entry.requestId);
      if (!stream.payload) return;
      const decoded = base64Entity(reply?.bufferedData, L.resourceBuffer);
      if (!decoded.bytes || decoded.bytes.length + stream.payload.bytes > L.resourceBuffer) return this.#discard(key, stream);
      stream.payload.buffered = decoded.bytes;
      this.#complete(key, stream);
    } catch {
      this.#discard(key, stream);
    }
  }

  data(entry, attachment, { requestId, data, dataLength }) {
    const key = keyOf(attachment, requestId);
    const stream = this.#streams.get(key);
    if (!stream) {
      if (entry && entry.attachmentId === attachment && entry.s === undefined && dataLength > 0) this.#earlyData.add(entry);
      return;
    }
    const payload = stream.payload;
    if (!payload) return;
    if (entry !== stream.entry || stream.finished || !this.#isCurrent(stream.entry) || !stream.payload
      || !Number.isSafeInteger(dataLength) || dataLength < 0) return this.#discard(key, stream);
    if (data === undefined) {
      if (dataLength > 0 && payload.chunks.length) return this.#discard(key, stream);
      payload.prefix += dataLength;
      if (payload.prefix + payload.bytes > L.resourceBuffer) this.#discard(key, stream);
      return;
    }
    if (Math.max(payload.prefix, payload.buffered?.length ?? 0) + payload.bytes + dataLength > L.resourceBuffer) {
      return this.#discard(key, stream);
    }
    const decoded = base64Entity(data, dataLength);
    if (!decoded.bytes || decoded.bytes.length !== dataLength || payload.chunks.length >= MAX_CHUNKS) return this.#discard(key, stream);
    if (!dataLength) return;
    payload.chunks.push(decoded.bytes);
    payload.bytes += dataLength;
  }

  finish(attachment, requestId, entry) {
    const key = keyOf(attachment, requestId);
    const stream = this.#streams.get(key);
    if (!stream) return;
    if (stream.entry !== entry || !stream.payload) return this.#remove(key, stream);
    stream.finished = true;
    this.#complete(key, stream);
  }

  retire(entry) {
    const key = keyOf(entry.attachmentId, entry.requestId);
    const stream = this.#streams.get(key);
    if (stream?.entry === entry) this.#discard(key, stream);
  }

  discard(sharedOnly = false) {
    for (const [key, stream] of this.#streams) if (!sharedOnly || stream.entry.shared) this.#discard(key, stream);
  }

  #discard(key, stream) {
    stream.payload = undefined;
    if (stream.finished) this.#remove(key, stream);
  }

  #remove(key, stream) {
    stream.payload = undefined;
    this.#streams.delete(key);
  }

  #complete(key, stream) {
    const { entry, payload } = stream;
    if (!stream.finished || !payload?.buffered) return;
    this.#remove(key, stream);
    const size = payload.prefix + payload.bytes;
    const expected = responseEntityLength(entry.resHeaders);
    if (payload.buffered.length !== payload.prefix || (expected !== undefined && size !== expected) || (!size && expected !== 0)
      || !this.#isCurrent(entry) || !eligible(entry)) return;
    const bytes = Buffer.concat([payload.buffered, ...payload.chunks], size);
    const entity = { bytes, type: entry.mt };
    let projection = inspectResponseEntity(entry, entity);
    if (projection.representation === 'entity-bytes' && !/^utf-?8$/i.test(entry.inspectionCharset ?? '')) {
      projection = { status: 'structure-only' };
    }
    sources.set(entry, { source: entitySource(entity, L.resourceBuffer, projection), body: projection.schema ? projection : undefined });
  }
}
