import { useState } from 'react';
import type { SortState } from './format';

/*
 * Screen state that survives a reload: filters, searches, sorting, pages and inner tabs live in the query
 * after the screen's hash, as in "#/orcamentos?status=SENT&page=2". Each value is read once, when the screen
 * opens, and written with replaceState, so typing does not add entries to the browser's Back button.
 */

type Entries = [string, string][];
/** Reads one value from the address, or undefined when it is missing or invalid. */
type Codec<T> = { read: (params: URLSearchParams, key: string) => T | undefined; write: (value: T, key: string) => Entries };

const queryStart = (hash: string) => { const at = hash.indexOf('?'); return at < 0 ? hash.length : at; };
/** The screen part of a hash, without the query. */
export const hashPath = (hash: string) => hash.slice(0, queryStart(hash));
export const hashParams = (hash: string) => new URLSearchParams(hash.slice(queryStart(hash) + 1));

/** Replaces every parameter named key or key.something, leaving the other screens' values alone. */
export function withEntries(hash: string, key: string, entries: Entries) {
  const params = hashParams(hash);
  for (const name of [...params.keys()]) if (name === key || name.startsWith(key + '.')) params.delete(name);
  for (const [name, value] of entries) if (value) params.append(name, value);
  const query = params.toString();
  return hashPath(hash) + (query ? '?' + query : '');
}

/** A text, optionally limited to known values such as a status list. */
export const text = <T extends string = string>(allowed?: readonly T[]): Codec<T> => ({
  read: (params, key) => {
    const value = params.get(key);
    return value !== null && (!allowed || allowed.includes(value as T)) ? value as T : undefined;
  },
  write: (value, key) => [[key, value]],
});

/** A page number from 1 up. */
export const pageNumber: Codec<number> = {
  read: (params, key) => {
    const value = params.get(key);
    return value && /^[1-9]\d{0,5}$/.test(value) ? Number(value) : undefined;
  },
  write: (value, key) => [[key, String(value)]],
};

/** A column order such as "createdAt:desc". "none" keeps the unsorted view when the default is sorted. */
export const sorting: Codec<SortState> = {
  read: (params, key) => {
    const value = params.get(key);
    if (value === 'none') return null;
    const match = value && /^([\w.]{1,40}):(asc|desc)$/.exec(value);
    return match ? { key: match[1], direction: match[2] as 'asc' | 'desc' } : undefined;
  },
  write: (value, key) => [[key, value ? value.key + ':' + value.direction : 'none']],
};

/** A period such as "2026-11-01..2026-11-30", read only when both days exist and are in order. */
export const dateRange: Codec<{ from: string; to: string }> = {
  read: (params, key) => {
    const match = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(params.get(key) ?? '');
    const valid = (day: string) => { const date = new Date(day + 'T00:00:00Z'); return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day); };
    return match && valid(match[1]) && valid(match[2]) && match[1] <= match[2] ? { from: match[1], to: match[2] } : undefined;
  },
  write: (value, key) => [[key, value.from + '..' + value.to]],
};

/**
 * A set of filter fields, stored as key.field. Filters sent to the API name their fields, so the address cannot
 * inject other parameters; filters applied in the browser may leave the list out.
 */
export function record<F extends string = string>(fields?: readonly F[]): Codec<Partial<Record<F, string>>> {
  const allowed = (field: string): field is F => !fields || fields.includes(field as F);
  return {
    read: (params, key) => {
      const found = Object.fromEntries([...params].flatMap(([name, value]) => {
        const field = name.slice(key.length + 1);
        return name.startsWith(key + '.') && value && allowed(field) ? [[field, value]] : [];
      })) as Partial<Record<F, string>>;
      return Object.keys(found).length ? found : undefined;
    },
    write: (value, key) => Object.entries(value).flatMap(([field, item]) =>
      allowed(field) && typeof item === 'string' && item ? [[key + '.' + field, item] as [string, string]] : []),
  };
}

/** Reads a value from a hash, falling back to the screen's default. */
export function readHash<T>(hash: string, key: string, codec: Codec<T>, fallback: T) {
  // Only undefined means "missing": null is a real choice, such as an unsorted table.
  const value = codec.read(hashParams(hash), key);
  return value === undefined ? fallback : value;
}

/** Writes a value into a hash. The default is left out, so a screen without filters keeps a clean address. */
export const writeHash = <T>(hash: string, key: string, codec: Codec<T>, fallback: T, value: T) =>
  withEntries(hash, key, JSON.stringify(value) === JSON.stringify(fallback) ? [] : codec.write(value, key));

/** Like useState, but kept in the address so a reload shows the same view. */
export function useUrlState<T>(key: string, codec: Codec<T>, fallback: T) {
  const [value, setValue] = useState(() => readHash(location.hash, key, codec, fallback));
  function set(next: T) {
    setValue(next);
    const hash = writeHash(location.hash, key, codec, fallback, next);
    if (hash !== location.hash) history.replaceState(history.state, '', hash);
  }
  return [value, set] as const;
}
