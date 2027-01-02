/** At most `length` characters, never half of one, and nothing a database refuses to keep. */
export const cut = (text, length) => [...text.slice(0, length * 2)].slice(0, length).join('').replaceAll('\0', '').toWellFormed();
