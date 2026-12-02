import { describe, expect, it } from "@jest/globals";
import { formatTimeLeft } from "./utils";

describe("formatTimeLeft", () => {
  it("shows m:ss under an hour and h:mm:ss above", () => {
    expect(formatTimeLeft(29 * 60_000 + 5_000)).toBe("29:05");
    expect(formatTimeLeft(11 * 3_600_000 + 58 * 60_000 + 3_000)).toBe("11:58:03");
  });

  it("rounds up partial seconds and never goes negative", () => {
    expect(formatTimeLeft(1)).toBe("0:01");
    expect(formatTimeLeft(-5_000)).toBe("0:00");
  });
});
