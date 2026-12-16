/**
 * @template {{name: string}} T
 * @param {T[]} selection
 * @returns {T[]}
 */
export function orderZipVolumes(selection) {
  const end = selection.filter(({ name }) => /\.zip$/i.test(name));
  if (end.length !== 1 || selection.length < 2) throw new Error('Selecciona todas las partes y el archivo final .zip.');
  const base = end[0].name.slice(0, -4).toLowerCase();
  const parts = selection.filter((asset) => asset !== end[0]).map((asset) => {
    const match = /^(.*)\.z(\d{2,})$/i.exec(asset.name);
    if (!match || match[1].toLowerCase() !== base) throw new Error('Todas las partes deben pertenecer al mismo ZIP.');
    return { asset, disk: Number(match[2]) };
  }).sort((left, right) => left.disk - right.disk);
  if (parts.some(({ disk }, index) => disk !== index + 1)) throw new Error('Hay volúmenes duplicados o faltan partes del ZIP.');
  return [...parts.map(({ asset }) => asset), end[0]];
}
