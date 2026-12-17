import {referencedObjects} from "./object-roots.js";
import type { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { openSync, fstatSync, readSync, closeSync, lstatSync, existsSync, mkdirSync, writeFileSync, renameSync, unlinkSync } from "node:fs";

export type LocalObjectRef = Readonly<{provider: "local"; key: string; hash: string}>;
export type ObjectRefOptions = {objectRefs?: boolean};

export function localObjectRef(key: unknown, expectedHash: unknown = key): LocalObjectRef {
  if (typeof key !== "string" || key.length !== 64 || !/^[0-9a-f]{64}$/.test(key) || key !== expectedHash)
    throw Error("INVALID_OBJECT_REFERENCE");
  return {provider: "local", key, hash: key};
}

export function encodeObjectRef(ref: LocalObjectRef): string {
  if (!ref || typeof ref !== "object" || Reflect.ownKeys(ref).length !== 3 ||
      !["provider", "key", "hash"].every(k => Object.hasOwn(ref,k)) || ref.provider !== "local")
    throw Error("INVALID_OBJECT_REFERENCE");
  const {key,hash} = ref;
  if (typeof hash !== "string") throw Error("INVALID_OBJECT_REFERENCE");
  return localObjectRef(key, hash).key;
}

export function decodeObjectSlot(key: unknown, expectedHash: unknown = key) {
  return key === null ? null : localObjectRef(key,expectedHash);
}

// Legacy readers distinguish a malformed physical key from a valid object's
// content not matching its business digest. Keep those public errors distinct.
export function objectRefFromLegacyKey(key: string): LocalObjectRef {
  try {
    return localObjectRef(key);
  } catch {
    throw Error("INVALID_OBJECT_KEY");
  }
}

function physicalKey(value: string | LocalObjectRef) {
  return typeof value === "string" ? objectRefFromLegacyKey(value).key : encodeObjectRef(value);
}
export function objectPath(profile: string, ref: string | LocalObjectRef) {
  const key = physicalKey(ref);
  return join(profile, "objects", "sha256", key.slice(0, 2), key.slice(2));
}
export const digest = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");
export function put(profile: string, bytes: Buffer) {
  return encodeObjectRef(putObject(profile, bytes));
}

export function putObject(profile: string, bytes: Buffer): LocalObjectRef {
  if (bytes.length > maxObjectBytes) throw Error("OBJECT_SIZE_LIMIT");
  const key = digest(bytes),
    path = safeObject(profile, key);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
    try {
      renameSync(tmp, path);
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  }
  for (const _ of readChunks(profile,key)) { /* verify without retaining the payload */ }
  return localObjectRef(key);
}

const maxObjectBytes = 64 * 1024 * 1024;
function safeObject(profile:string,key:string) {
  const file=objectPath(profile,key);
  for(const parent of [join(profile,"objects"),dirname(dirname(file)),dirname(file)])
    if(existsSync(parent) && !lstatSync(parent).isDirectory()) throw Error("INVALID_OBJECT_PATH");
  if(existsSync(file) && !lstatSync(file).isFile()) throw Error("INVALID_OBJECT_PATH");
  return file;
}

// Values yielded before EOF must only go to staging; the final iteration
// verifies the digest. get() returns content after verification.
export function* readChunks(profile:string,ref:string | LocalObjectRef,limit=maxObjectBytes) {
  if(!Number.isSafeInteger(limit)||limit<0||limit>maxObjectBytes) throw Error("INVALID_OBJECT_LIMIT");
  const key=physicalKey(ref);
  const fd=openSync(safeObject(profile,key),"r"), check=createHash("sha256");
  try {
    const st=fstatSync(fd);
    if(!st.isFile()||st.size>limit) throw Error("OBJECT_SIZE_LIMIT");
    let total=0;
    while(true) {
      const chunk=Buffer.allocUnsafe(Math.min(65536,limit-total+1));
      const count=readSync(fd,chunk,0,chunk.length,null);
      if(!count) break;
      total+=count;
      if(total>limit) throw Error("OBJECT_SIZE_LIMIT");
      const data=chunk.subarray(0,count);
      check.update(data);
      yield data;
    }
    if(check.digest("hex")!==key) throw Error("OBJECT_HASH_MISMATCH");
  } finally {closeSync(fd);}
}
export function get(profile:string,key:string | LocalObjectRef,limit?:number) {
  return Buffer.concat([...readChunks(profile,key,limit)]);
}
export function objectExists(profile:string,ref:string | LocalObjectRef) {
  return existsSync(safeObject(profile,physicalKey(ref)));
}
// The caller holds BEGIN IMMEDIATE and has established that no retained root
// references the key. This primitive is not exposed through any host tool.
export function deleteUnreferenced(db:DatabaseSync,profile:string,key:string,roots:ReadonlySet<string>) {
  if(!db.isTransaction || dirname(db.location()!)!==profile || roots.has(key) || referencedObjects(db).has(key)) throw Error("OBJECT_PROTECTED");
  const file=safeObject(profile,key);
  if(!existsSync(file)) return false;
  unlinkSync(file);
  return true;
}
