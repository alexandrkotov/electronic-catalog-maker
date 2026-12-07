import { describe, expect, test } from "bun:test";
import { GARAGE_KEY, garageFindUrl, garageSwitch } from "./garageLink.js";

function memory(): Map<string, string> & { getItem(k: string): string | null; setItem(k: string, v: string): void } {
  const m = new Map<string, string>() as Map<string, string> & { getItem(k: string): string | null; setItem(k: string, v: string): void };
  m.getItem = (k) => m.get(k) ?? null;
  m.setItem = (k, v) => void m.set(k, v);
  return m;
}

describe("garageFindUrl", () => {
  test("puts the trimmed part number into the find page's fragment", () => {
    expect(garageFindUrl(" 12-345 A ")).toBe("https://garage.tapalog.com/find#p=12-345%20A");
    expect(garageFindUrl("A+B&C#1")).toBe("https://garage.tapalog.com/find#p=A%2BB%26C%231");
  });
  test("no part number, no link", () => {
    expect(garageFindUrl("  ")).toBeNull();
  });
});

describe("garageSwitch", () => {
  test("off until turned on; the choice is remembered", () => {
    const s = memory();
    expect(garageSwitch(new URLSearchParams(""), s)).toBe(false);
    expect(garageSwitch(new URLSearchParams("garage=on"), s)).toBe(true);
    expect(s.get(GARAGE_KEY)).toBe("on");
    expect(garageSwitch(new URLSearchParams("src=x.ecatm"), s)).toBe(true);
    expect(garageSwitch(new URLSearchParams("garage=off"), s)).toBe(false);
    expect(garageSwitch(new URLSearchParams(""), s)).toBe(false);
  });
  test("other values change nothing", () => {
    const s = memory();
    s.setItem(GARAGE_KEY, "on");
    expect(garageSwitch(new URLSearchParams("garage=yes"), s)).toBe(true);
  });
  test("blocked storage: only this visit's link counts", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(garageSwitch(new URLSearchParams("garage=on"), blocked)).toBe(true);
    expect(garageSwitch(new URLSearchParams(""), blocked)).toBe(false);
    expect(garageSwitch(new URLSearchParams("garage=on"), null)).toBe(true);
    expect(garageSwitch(new URLSearchParams(""), null)).toBe(false);
  });
});
