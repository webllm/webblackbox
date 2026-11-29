import type { ChromeApi, DownloadChange } from "../shared/chrome-api.js";

export function waitForDownload(
  downloads: NonNullable<ChromeApi["downloads"]>,
  id: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      downloads.onChanged.removeListener(onChange);
      downloads.onErased.removeListener(onErase);
      if (error) reject(error);
      else resolve();
    };
    const check = (state?: string, error?: string) => {
      if (state === "complete") finish();
      else if (state === "interrupted")
        finish(new Error(`Download interrupted (${error ?? "unknown reason"}).`));
    };
    const onChange = (change: DownloadChange) => {
      if (change.id === id) check(change.state?.current, change.error?.current);
    };
    const onErase = (erased: number) => {
      if (erased === id) finish(new Error("Download removed."));
    };
    downloads.onChanged.addListener(onChange);
    downloads.onErased.addListener(onErase);
    // A small file can finish before downloads.download resolves with its ID.
    void downloads.search({ id }).then(([item]) => {
      if (item) check(item.state, item.error);
      else onErase(id);
    }, finish);
  });
}
