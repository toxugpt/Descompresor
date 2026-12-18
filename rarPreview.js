/** @typedef {import('./zipArchives').ArchiveEntry} ArchiveEntry */

/**
 * @param {(password: string) => Promise<ArchiveEntry[]>} inspect
 * @param {(entryId: number, password: string) => Promise<number>} verifyEntry
 * @param {string} password
 */
export async function readRarPreviewIndex(inspect, verifyEntry, password) {
  let index;
  try {
    index = await inspect('');
  } catch (error) {
    // When the headers are encrypted, reading them with the password verifies it.
    if (!password || error?.code !== 'RAR_PASSWORD_REQUIRED') throw error;
    return inspect(password);
  }

  const encrypted = index.filter((entry) => entry.encrypted && !entry.directory);
  if (!encrypted.length) return index;
  if (!password) {
    throw Object.assign(new Error('El RAR necesita una contraseña.'), { code: 'RAR_PASSWORD_REQUIRED' });
  }

  // Empty entries are a poor password sample when an encrypted payload is available.
  const nonempty = encrypted.filter(({ size }) => size > 0);
  const candidates = nonempty.length ? nonempty : encrypted;
  const first = candidates[0];
  // Solid archives may have to decode preceding entries, so verify the earliest suitable file.
  const sample = first.solid === false
    ? candidates.reduce((smallest, entry) => entry.size < smallest.size ? entry : smallest)
    : first;
  if (await verifyEntry(sample.id, password) !== 1) {
    throw new Error('No se pudo comprobar la contraseña del RAR.');
  }
  return index;
}
