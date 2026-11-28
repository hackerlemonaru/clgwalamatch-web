import { describe, expect, it } from "vitest";
import { promptAnswerError } from "./prompt-validation";

describe("promptAnswerError", () => {
  it("rejects short answers", () => {
    expect(promptAnswerError("chai")).toBe("write something real…");
  });

  it("rejects digits only", () => {
    expect(promptAnswerError("111111111111")).toBe("write something real…");
  });

  it("rejects a repeated character", () => {
    expect(promptAnswerError("aaaaaaaaaaaaaaa")).toBe("write something real…");
  });

  it("accepts a specific answer", () => {
    expect(promptAnswerError("the canteen uncle knows my order by heart")).toBeNull();
  });
});
