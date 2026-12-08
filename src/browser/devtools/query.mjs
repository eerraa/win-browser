import { fail } from '../../shared/contract.mjs';
import { DEVTOOLS_LIMITS } from './limits.mjs';

const L = DEVTOOLS_LIMITS;

const FILTERS = {
  console: { level: ['error', 'warn', 'warning', 'info', 'log', 'debug'] },
  network: { status: null, type: null, method: null, is: ['failed', 'running', 'cached'] },
};

export function parseFilter(filter, kind) {
  const terms = { text: [] };
  for (const token of String(filter ?? '').trim().split(/\s+/).filter(Boolean)) {
    const match = /^([a-z]+):(.+)$/i.exec(token);
    const key = match?.[1].toLowerCase();
    if (!match || !Object.hasOwn(FILTERS[kind], key)) { terms.text.push(token.toLowerCase()); continue; }
    const values = match[2].toLowerCase().split(',').filter(Boolean);
    const allowed = FILTERS[kind][key];
    if (allowed && values.some(value => !allowed.includes(value))) fail('INVALID_ARGUMENT', `${kind} filter ${key}: accepts ${allowed.join('|')}`);
    if (key === 'status' && values.some(value => !/^\d(?:\d\d|xx)$/.test(value))) fail('INVALID_ARGUMENT', 'network filter status: accepts a code such as 404 or a class such as 4xx');
    (terms[key] ??= []).push(...values);
  }
  return terms;
}

export function matchesNetworkFilter(entry, terms) {
  return (!terms.status || terms.status.some(code => code.endsWith('xx') ? Math.floor(entry.s / 100) === Number(code[0]) : entry.s === Number(code)))
    && (!terms.type || terms.type.includes(entry.ty))
    && (!terms.method || terms.method.includes(entry.m.toLowerCase()))
    && (!terms.is || terms.is.every(is => is === 'failed' ? entry.st === 'fail' || entry.s >= 400
      : is === 'running' ? entry.st === 'run' : !!entry.c))
    && terms.text.every(text => entry.url.toLowerCase().includes(text));
}

export function collapse(rows) {
  const out = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (last && ['lv', 'k', 'msg', 'at', 'in', 'req'].every(key => last[key] === row[key])) {
      last.n = (last.n ?? 1) + 1;
      last.i = row.i;
    } else out.push({ ...row });
  }
  return out;
}

export function page(rows, since, limit, cursor, position) {
  const size = limit ?? L.rows;
  const selected = since === undefined ? rows.slice(-size) : rows.slice(0, size);
  return {
    selected,
    next: since !== undefined && selected.length < rows.length ? position(selected.at(-1)) : cursor,
    omitted: rows.length - selected.length || undefined,
  };
}
