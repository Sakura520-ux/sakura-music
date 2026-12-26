const crypto = require("crypto");

// 内置混淆派生的 AES-256-GCM 密钥（确保托管音源以密文存盘，仅在主进程内存中解密运行）
const KEY_PARTS = ["Sakura", "Audio", "Core", "2026", "ManagedVault", "554849242"];
function deriveVaultKey() {
  return crypto.createHash("sha256").update(KEY_PARTS.join("::")).digest();
}

function encryptVaultPayload(obj) {
  const key = deriveVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  // 格式: [4B magic "SKV1"][12B iv][16B authTag][ciphertext]
  return Buffer.concat([Buffer.from("SKV1", "ascii"), iv, tag, encrypted]);
}

function decryptVaultPayload(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) return null;
  if (buf.subarray(0, 4).toString("ascii") !== "SKV1") return null;
  try {
    const key = deriveVaultKey();
    const iv = buf.subarray(4, 16);
    const tag = buf.subarray(16, 32);
    const body = buf.subarray(32);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(body), decipher.final()]);
    return JSON.parse(plain.toString("utf8"));
  } catch (_) {
    return null;
  }
}

function encryptStringToBase64(text) {
  return encryptVaultPayload({ text: String(text || "") }).toString("base64");
}

function decryptStringFromBase64(b64) {
  const res = decryptVaultPayload(Buffer.from(String(b64 || ""), "base64"));
  return res && typeof res.text === "string" ? res.text : "";
}

module.exports = {
  encryptVaultPayload,
  decryptVaultPayload,
  encryptStringToBase64,
  decryptStringFromBase64,
};
