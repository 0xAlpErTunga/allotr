// Worker thread for the off-machine backup: encrypting a whole database copy is CPU work on hundreds of MB at most, and on
// the main thread it would stall every request for that long. The result goes back as a transferred ArrayBuffer (no copy).

import { parentPort, workerData } from "node:worker_threads";
import { encryptBackupFile } from "./offsite.ts";

const { path, publicKey } = workerData as { path: string; publicKey: string };
const out = encryptBackupFile(path, publicKey);
const whole = out.byteOffset === 0 && out.byteLength === out.buffer.byteLength;
const ab = whole ? out.buffer : out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
parentPort!.postMessage(ab, [ab]);
