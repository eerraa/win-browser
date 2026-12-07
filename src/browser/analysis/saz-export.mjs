import { TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js/lib/zip-core-native.js';

function message(start, text) {
  if (text === undefined) return start + '\r\n\r\n';
  return start + '\r\nContent-Type: application/json\r\nContent-Length: ' + Buffer.byteLength(text)
    + '\r\n\r\n' + text;
}

export async function exportSaz(har, check, signal) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  const add = async (name, text) => {
    check();
    await writer.add(name, new TextReader(text), { signal });
  };
  const representation = 'Projected HAR rendered as HTTP/1.1. Original headers and omitted bodies are unavailable.';
  const metadata = [];
  for (const [index, entry] of har.log.entries.entries()) {
    const { request, response } = entry;
    const prefix = 'raw/' + String(index + 1).padStart(3, '0');
    await add(prefix + '_c.txt', message(request.method + ' ' + request.url + ' HTTP/1.1', request.postData?.text));
    if (response.status) {
      await add(prefix + '_s.txt', message('HTTP/1.1 ' + response.status + ' ', response.content.text));
    }
    await add(prefix + '_m.xml', '<Session SID="' + (index + 1) + '"><SessionFlags><SessionFlag N="ui-comments" V="'
      + representation + '"/></SessionFlags></Session>');
    metadata.push({ session: index + 1, id: entry._id, protocol: request.httpVersion || null,
      requestBody: request._bodyOmitted ?? (request.postData ? 'projected' : 'not-reported'),
      responseBody: response._bodyOmitted ?? (response.content.text === undefined ? 'not-reported' : 'projected'),
      responseStatus: response.status || null });
  }
  await add('win-browser.json', JSON.stringify({ representation, sessions: metadata }));
  const bytes = await writer.close();
  check();
  return bytes;
}
