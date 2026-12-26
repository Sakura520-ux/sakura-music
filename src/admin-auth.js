"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
let inspector = null;
try {
  inspector = require("inspector");
} catch (_) {}

// 310,000 轮 PBKDF2-HMAC-SHA256 异或分片（不存储明文密码，防离线暴力撞库）
const PBKDF2_ITERS = 310000;
const _M = [
  25, 192, 66, 228, 14, 184, 127, 146, 242, 17, 107, 168, 199, 63, 196, 238,
  27, 23, 174, 29, 211, 252, 65, 42, 83, 132, 155, 121, 230, 125, 169, 115,
];
const _S = [
  56, 120, 147, 253, 7, 16, 155, 15, 128, 1, 52, 249, 252, 83, 108, 164,
  167, 34, 241, 143, 200, 119, 179, 108, 228, 21, 190, 173, 58, 179, 130, 212,
];
const _D = [
  43, 178, 117, 138, 31, 105, 114, 251, 32, 203, 101, 99, 167, 174, 95, 241,
  150, 26, 115, 12, 57, 92, 25, 186, 253, 126, 152, 14, 5, 229, 18, 2,
];

const SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 会话 4 小时自动过期
const LOCKOUT_LADDER_MS = [0, 0, 0, 30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000];

function reconstructMaterial() {
  const salt = Buffer.alloc(32);
  const expected = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) {
    salt[i] = _S[i] ^ _M[i];
    expected[i] = _D[i] ^ _M[(i * 7 + 3) & 31];
  }
  return { salt, expected };
}

function isDebuggerAttached() {
  try {
    if (inspector && typeof inspector.url === "function" && inspector.url()) return true;
  } catch (_) {}
  const flags = [...(process.execArgv || []), ...(process.argv || [])];
  for (const arg of flags) {
    const a = String(arg || "").toLowerCase();
    if (
      a.startsWith("--inspect") ||
      a.startsWith("--debug") ||
      a.startsWith("--remote-debugging-port") ||
      a.startsWith("--remote-debugging-pipe")
    ) {
      return true;
    }
  }
  return false;
}

class AdminAuthGuard {
  constructor(userDataDir) {
    this.gateFile = path.join(userDataDir, ".sk-gate.dat");
    this._hmacKey = crypto
      .createHash("sha256")
      .update(Buffer.from(_M))
      .update("sakura-gate-mac-v2")
      .digest();
    this._sessionToken = null;
    this._sessionExpiresAt = 0;
    this._state = this._loadGateState();
  }

  _sign(payloadStr) {
    return crypto.createHmac("sha256", this._hmacKey).update(payloadStr).digest("hex");
  }

  _loadGateState() {
    try {
      if (!fs.existsSync(this.gateFile)) return { fails: 0, lockUntil: 0 };
      const raw = JSON.parse(fs.readFileSync(this.gateFile, "utf8"));
      const body = JSON.stringify({ fails: Number(raw.fails) || 0, lockUntil: Number(raw.lockUntil) || 0 });
      const sig = this._sign(body);
      if (
        typeof raw.sig !== "string" ||
        raw.sig.length !== sig.length ||
        !crypto.timingSafeEqual(Buffer.from(raw.sig), Buffer.from(sig))
      ) {
        // 锁定状态文件被外部篡改：自动处罚锁定 10 分钟
        return { fails: 5, lockUntil: Date.now() + 10 * 60 * 1000 };
      }
      return { fails: Number(raw.fails) || 0, lockUntil: Number(raw.lockUntil) || 0 };
    } catch (_) {
      return { fails: 0, lockUntil: 0 };
    }
  }

  _saveGateState() {
    try {
      const body = JSON.stringify({
        fails: this._state.fails,
        lockUntil: this._state.lockUntil,
      });
      const wrapped = JSON.stringify({
        fails: this._state.fails,
        lockUntil: this._state.lockUntil,
        sig: this._sign(body),
      });
      fs.writeFileSync(this.gateFile, wrapped, "utf8");
    } catch (_) {}
  }

  _clearSession() {
    if (this._sessionToken) {
      this._sessionToken.fill(0);
      this._sessionToken = null;
    }
    this._sessionExpiresAt = 0;
  }

  unlock(rawPassword) {
    if (isDebuggerAttached()) {
      this._clearSession();
      return { ok: false, error: "检测到调试环境，管理员认证已禁止", lockedSeconds: 0 };
    }

    const now = Date.now();
    if (this._state.lockUntil > now) {
      const waitSec = Math.max(1, Math.ceil((this._state.lockUntil - now) / 1000));
      return {
        ok: false,
        error: `尝试次数过多，请 ${waitSec} 秒后再试`,
        lockedSeconds: waitSec,
      };
    }

    const pwd = typeof rawPassword === "string" ? rawPassword.trim() : "";
    if (!pwd || pwd.length > 64) {
      return this._recordFailure();
    }

    const { salt, expected } = reconstructMaterial();
    let derived = null;
    let matched = false;
    try {
      derived = crypto.pbkdf2Sync(pwd, salt, PBKDF2_ITERS, 32, "sha256");
      matched = derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    } finally {
      salt.fill(0);
      expected.fill(0);
      if (derived) derived.fill(0);
    }

    if (!matched) {
      return this._recordFailure();
    }

    this._state = { fails: 0, lockUntil: 0 };
    this._saveGateState();
    this._clearSession();
    this._sessionToken = crypto.randomBytes(32);
    this._sessionExpiresAt = now + SESSION_TTL_MS;
    return {
      ok: true,
      token: this._sessionToken.toString("hex"),
    };
  }

  _recordFailure() {
    this._state.fails = (this._state.fails || 0) + 1;
    const idx = Math.min(this._state.fails, LOCKOUT_LADDER_MS.length - 1);
    const penalty = LOCKOUT_LADDER_MS[idx] || 0;
    if (penalty > 0) {
      this._state.lockUntil = Date.now() + penalty;
    }
    this._saveGateState();
    if (penalty > 0) {
      const sec = Math.ceil(penalty / 1000);
      return {
        ok: false,
        error: `密码错误，已安全锁定 ${sec} 秒`,
        lockedSeconds: sec,
      };
    }
    const left = Math.max(1, 3 - this._state.fails);
    return {
      ok: false,
      error: `密码错误（还可连续尝试 ${left} 次）`,
      lockedSeconds: 0,
    };
  }

  lock() {
    this._clearSession();
    return { ok: true };
  }

  verifyToken(tokenHex) {
    if (isDebuggerAttached()) {
      this._clearSession();
      return false;
    }
    if (!this._sessionToken || Date.now() > this._sessionExpiresAt) {
      this._clearSession();
      return false;
    }
    if (typeof tokenHex !== "string" || tokenHex.length !== 64 || !/^[a-f0-9]{64}$/i.test(tokenHex)) {
      return false;
    }
    try {
      const provided = Buffer.from(tokenHex, "hex");
      return provided.length === this._sessionToken.length && crypto.timingSafeEqual(provided, this._sessionToken);
    } catch (_) {
      return false;
    }
  }

  assertAuthorized(tokenHex) {
    if (!this.verifyToken(tokenHex)) {
      throw new Error("未授权操作：请先通过管理员身份验证");
    }
  }
}

module.exports = { AdminAuthGuard, isDebuggerAttached };
