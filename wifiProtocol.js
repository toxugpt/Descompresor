export const HEADER_LIMIT = 8192;

/** @param {string} address */
export function privateWifiAddress(address) {
  const valid = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!valid) return false;
  const [first, second, ...rest] = valid.slice(1).map(Number);
  return [first, second, ...rest].every((part) => part <= 255) &&
    (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168));
}

/** @param {Uint8Array} bytes */
export function parseWifiRequest(bytes) {
  const [line, ...fields] = new TextDecoder().decode(bytes).split('\r\n');
  const request = /^(GET|PUT) (\/[A-Za-z0-9/.]+) HTTP\/1\.[01]$/.exec(line);
  if (!request) throw new Error('Solicitud HTTP inválida.');
  const headers = new Map();
  for (const field of fields) {
    const match = /^([a-z0-9!#$%&'*+.^_`|~-]+):[ \t]*([\x20-\x7e]*)$/i.exec(field);
    if (!match) throw new Error('Cabecera HTTP inválida.');
    const key = match[1].toLowerCase();
    if (headers.has(key)) throw new Error('Cabecera HTTP duplicada.');
    headers.set(key, match[2].trim());
  }
  if (headers.has('transfer-encoding') || headers.has('expect')) throw new Error('Tipo de solicitud no admitido.');
  const count = headers.get('content-length');
  const size = Number(count ?? 0);
  if ((count !== undefined && !/^\d+$/.test(count)) || !Number.isSafeInteger(size) ||
      (request[1] === 'PUT' ? count === undefined : size !== 0)) {
    throw new Error('Tamaño HTTP inválido.');
  }
  return { method: request[1], path: request[2], headers, size };
}
