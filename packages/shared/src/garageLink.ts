// "In garage" buttons: a part's button opens Tapalog Garage (a separate Windows
// program for boxes on shelves) at a search for the part's number, through
// garage.tapalog.com/find, which knows the garages this browser is connected to.
// Off unless the visitor turned them on with a link (?garage=on, see
// tapalog.com/garage/); shop embeds never show them.
import type { KeyValueStorage } from "./types.js";

/** Where the standalone viewer remembers the visitor's choice. */
export const GARAGE_KEY = "ecm-garage";

/** garage.tapalog.com's find page for a part number (null when there is none). */
export function garageFindUrl(partNumber: string): string | null {
  const part = partNumber.trim();
  return part ? `https://garage.tapalog.com/find#p=${encodeURIComponent(part)}` : null;
}

/**
 * Reads ?garage=on / ?garage=off (saving it) and returns whether the buttons are on.
 * Without storage (or when the browser blocks it) only this visit's link counts.
 */
export function garageSwitch(params: URLSearchParams, storage: KeyValueStorage | null): boolean {
  const asked = params.get("garage");
  if (!storage) return asked === "on";
  try {
    if (asked === "on" || asked === "off") storage.setItem(GARAGE_KEY, asked);
    return storage.getItem(GARAGE_KEY) === "on";
  } catch {
    return asked === "on";
  }
}
