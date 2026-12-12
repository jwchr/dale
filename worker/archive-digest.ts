export const sha256 = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) => crypto.subtle.digest('SHA-256', bytes);
export const digestHex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
export const sha256BytesHex = async (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) => digestHex(await sha256(bytes));
