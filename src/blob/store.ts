/** The one storage port: a key-value blob store with conditional writes. */
export interface BlobStore {
  /** Body and ETag, or undefined when the key does not exist. */
  get(key: string): Promise<{ body: string; etag: string } | undefined>;
  /** Create-only write. Returns false (and writes nothing) if the key already exists. */
  putIfAbsent(key: string, body: string): Promise<boolean>;
  /** Overwrite only if the stored ETag still equals `etag`. Returns false otherwise (also for a missing key). */
  putIfMatch(key: string, body: string, etag: string): Promise<boolean>;
  /** Unconditional overwrite. */
  put(key: string, body: string): Promise<void>;
  /** Removes the key; a missing key is not an error. */
  delete(key: string): Promise<void>;
  /** All keys starting with `prefix`, with their ETags. */
  list(prefix: string): Promise<{ key: string; etag: string }[]>;
}
