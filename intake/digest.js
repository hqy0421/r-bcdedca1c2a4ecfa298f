const encoder = new TextEncoder();

function subtleCrypto() {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle) {
    throw new Error("A Web Crypto implementation is required to seal cards");
  }
  return cryptoApi.subtle;
}

export async function digestHex(value) {
  const data = typeof value === "string" ? encoder.encode(value) : value;
  const digest = await subtleCrypto().digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function utf8Bytes(value) {
  return encoder.encode(value);
}
