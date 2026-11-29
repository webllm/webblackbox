import { IndexedDbPipelineStorage } from "@webblackbox/pipeline/storage";

let storage: Promise<IndexedDbPipelineStorage> | undefined;

export function getRecordingStorage(): Promise<IndexedDbPipelineStorage> {
  return (storage ??= IndexedDbPipelineStorage.openEncrypted("webblackbox-flight-recorder").catch(
    (error) => {
      storage = undefined;
      throw error;
    }
  ));
}
