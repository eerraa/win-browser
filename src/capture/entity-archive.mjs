export const ENTITY_CONSENT_HEADER = 'x-wb-capture-entities';

const ENTITY_BYTES = 64 * 1024;

class EntityBytes {
  #buffer;
  #bytes = 0;

  get size() { return this.#bytes; }
  get tooLarge() { return this.#bytes > ENTITY_BYTES; }

  append(chunk) {
    if (this.tooLarge || !chunk.length) return;
    const offset = this.#bytes;
    this.#bytes += chunk.length;
    if (this.tooLarge) this.clear();
    else {
      this.#buffer ??= Buffer.alloc(ENTITY_BYTES);
      chunk.copy(this.#buffer, offset);
    }
  }

  encode() {
    return { bytes: this.#bytes, base64: this.#buffer?.toString('base64', 0, this.#bytes) ?? '' };
  }

  clear() {
    this.#buffer?.fill(0);
    this.#buffer = undefined;
  }
}

export class CaptureEntities {
  #request = new EntityBytes();
  #response;

  request(chunk) { this.#request?.append(chunk); }

  accept(values) {
    if (values?.length === 1 && values[0] === 'v1') this.#response = new EntityBytes();
    else {
      this.#request.clear();
      this.#request = undefined;
    }
  }

  response(chunk) { this.#response?.append(chunk); }

  archive(complete, remaining) {
    if (!complete) return { status: 'incomplete' };
    if (!this.#response) return { status: 'not-consented' };
    if (this.#request.tooLarge || this.#response.tooLarge) return { status: 'over-limit' };
    if (this.#request.size + this.#response.size > remaining) return { status: 'archive-limit' };
    return { status: 'saved', request: this.#request.encode(), response: this.#response.encode() };
  }

  clear() {
    this.#request?.clear();
    this.#response?.clear();
  }
}
