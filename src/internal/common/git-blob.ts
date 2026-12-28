import { createHash } from "node:crypto";

/** The SHA-1 git names a file's contents by, as a static site host names each file of a site: of `blob <size>\0` and the bytes. */
export function gitBlobSha(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}
