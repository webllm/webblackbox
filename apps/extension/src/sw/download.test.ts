import { expect, it, vi } from "vitest";
import { waitForDownload } from "./download.js";
import type { DownloadChange } from "../shared/chrome-api.js";

function events<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    addListener: (fn: (value: T) => void) => listeners.add(fn),
    removeListener: (fn: (value: T) => void) => listeners.delete(fn),
    listeners
  };
}
it("waits for the matching download and keeps interrupted exports retryable", async () => {
  const changed = events<DownloadChange>(),
    erased = events<number>();
  const downloads = {
    download: vi.fn(),
    search: vi.fn().mockResolvedValue([{ state: "in_progress" }]),
    onChanged: changed,
    onErased: erased
  };
  const done = waitForDownload(downloads, 4);
  for (const listener of changed.listeners) listener({ id: 7, state: { current: "complete" } });
  expect(changed.listeners.size).toBe(1);
  for (const listener of changed.listeners)
    listener({ id: 4, state: { current: "interrupted" }, error: { current: "USER_CANCELED" } });
  await expect(done).rejects.toThrow("USER_CANCELED");
  expect(erased.listeners.size).toBe(0);
  downloads.search.mockResolvedValue([{ state: "complete" }]);
  await expect(waitForDownload(downloads, 5)).resolves.toBeUndefined();
  expect(changed.listeners.size).toBe(0);
});
