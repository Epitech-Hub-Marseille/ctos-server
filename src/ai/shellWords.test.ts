import { describe, expect, it } from "vitest";
import { readParams, readValue, splitWords } from "./shellWords.js";

describe("shell words", () => {
  it("splits_on_blanks_and_keeps_quoted_words_together", () => {
    expect(splitWords(`say "hello there"  'and more' plain`)).toEqual(["say", "hello there", "and more", "plain"]);
  });

  it("keeps_an_empty_quoted_word_and_an_escaped_quote", () => {
    expect(splitWords(`do speak text="" x=a\\"b`)).toEqual(["do", "speak", "text=", 'x=a"b']);
  });

  it("refuses_a_quote_that_is_not_closed", () => {
    expect(() => splitWords(`say "oops`)).toThrow("not closed");
  });

  it("reads_numbers_booleans_and_text", () => {
    expect(readValue("0.5")).toBe(0.5);
    expect(readValue("-2")).toBe(-2);
    expect(readValue("true")).toBe(true);
    expect(readValue("happy")).toBe("happy");
    expect(readValue("1.2.3")).toBe("1.2.3");
  });

  it("reads_name_value_words_and_refuses_the_others", () => {
    expect(readParams(["forwardM=0.5", "mood=happy"])).toEqual({ forwardM: 0.5, mood: "happy" });
    expect(() => readParams(["oops"])).toThrow('"oops" is not name=value');
    expect(() => readParams(["=1"])).toThrow("not name=value");
  });
});
