import type { ExtensionMessageKey } from "./i18n.js";
import type { ExportVisuals } from "./messages.js";

/** Only send explicit exclusions. A missing override uses the session's own policy. */
export function appendExportVisuals(
  form: HTMLFormElement,
  available: ExportVisuals,
  t: (key: ExtensionMessageKey) => string
): () => Partial<ExportVisuals> {
  const controls = new Map<keyof ExportVisuals, HTMLInputElement>();
  for (const [key, id, text] of [
    ["includeScreenshots", "wb-export-screenshots", "exportIncludeScreenshots"],
    ["includeScreenRecordings", "wb-export-recording", "sessionsIncludeRecording"]
  ] as const) {
    if (!available[key]) continue;
    const label = document.createElement("label");
    label.className = "wb-toggle";
    const input = document.createElement("input");
    input.id = id;
    input.type = "checkbox";
    input.checked = true;
    label.append(input, t(text));
    form.append(label);
    controls.set(key, input);
  }
  return () => {
    const excluded: Partial<ExportVisuals> = {};
    for (const [key, input] of controls) {
      if (!input.checked) excluded[key] = false;
    }
    return excluded;
  };
}
