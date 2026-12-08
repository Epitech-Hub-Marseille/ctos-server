/** Splits a shell line into words. Quotes group words, a backslash keeps the next character as it is. */
export function splitWords(line: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: string | null = null;
  let hasWord = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === "\\" && index + 1 < line.length) {
      current += line[++index];
      hasWord = true;
    } else if (quote) {
      if (character === quote) quote = null;
      else current += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      hasWord = true;
    } else if (/\s/.test(character)) {
      if (hasWord) words.push(current);
      current = "";
      hasWord = false;
    } else {
      current += character;
      hasWord = true;
    }
  }
  if (quote) throw new Error(`A quote ${quote} is not closed`);
  if (hasWord) words.push(current);
  return words;
}

/** "speed=0.5" is the number 0.5, "on=true" a boolean, anything else stays text. */
export function readValue(text: string): number | string | boolean {
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

/** The name=value words of a line as params. A word without = is an error the model can read. */
export function readParams(words: string[]): Record<string, number | string | boolean> {
  const params: Record<string, number | string | boolean> = {};
  for (const word of words) {
    const separator = word.indexOf("=");
    if (separator < 1) throw new Error(`"${word}" is not name=value`);
    params[word.slice(0, separator)] = readValue(word.slice(separator + 1));
  }
  return params;
}
