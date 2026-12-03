import { expect } from "vite-plus/test";
import { placesReadingSchema } from "../../packages/agent-contracts/src/places.ts";

export async function savedPlace(address: URL) {
  const id = address.searchParams.get("place");
  expect(id).toBeTruthy();
  const response = await fetch(new URL("/pe/places", address));
  expect(response.ok).toBe(true);
  const { places } = placesReadingSchema.parse(await response.json());
  const place = places.find((row) => row.id === id);
  if (!place) throw new Error(`Host Place ${id} is absent`);
  return place;
}
