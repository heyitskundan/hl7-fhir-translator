import { DEFAULT_DELIMITERS, type Hl7Delimiters } from "./types.js";

/** Escapes plain text for use inside a component: delimiters become `\F\`, `\S\`, `\R\`, `\E\`, `\T\`, and line breaks become `\.br\`. */
export function escapeHl7Text(text: string, delimiters: Hl7Delimiters = DEFAULT_DELIMITERS): string {
  const { field, component, repetition, escape, subcomponent } = delimiters;
  const codes = new Map([
    [escape, "E"],
    [field, "F"],
    [component, "S"],
    [repetition, "R"],
    [subcomponent, "T"],
  ]);
  return [...text.replace(/\r\n|\r/g, "\n")]
    .map((char) => (char === "\n" ? `${escape}.br${escape}` : codes.has(char) ? `${escape}${codes.get(char)}${escape}` : char))
    .join("");
}

/** Reads the escape sequences of `escapeHl7Text` back into plain text. Any other sequence is left as written. */
export function unescapeHl7Text(text: string, delimiters: Hl7Delimiters = DEFAULT_DELIMITERS): string {
  const { field, component, repetition, escape, subcomponent } = delimiters;
  if (!escape || !text.includes(escape)) return text;
  const characters: Record<string, string> = { E: escape, F: field, S: component, R: repetition, T: subcomponent, ".br": "\n" };
  let result = "";
  let position = 0;
  while (position < text.length) {
    const end = text[position] === escape ? text.indexOf(escape, position + 1) : -1;
    const character = end === -1 ? undefined : characters[text.slice(position + 1, end)];
    if (character === undefined) {
      result += text[position];
      position += 1;
    } else {
      result += character;
      position = end + 1;
    }
  }
  return result;
}
