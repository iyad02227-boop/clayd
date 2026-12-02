/*
 * Password-sealed account vault.
 *
 * The relay never sees this file's output. A browser stores the signed API key
 * inside an AES-GCM blob whose key is derived from the account password with
 * PBKDF2-SHA256 (600k iterations). Signing out removes the live session key but
 * keeps this sealed blob, so returning users can unlock with their password.
 */
(function (global) {
  'use strict';

  var ITERATIONS = 600000;
  var encoder = new TextEncoder();
  var decoder = new TextDecoder();

  function subtle() {
    var api = global.crypto && global.crypto.subtle;
    if (!api) throw new Error('Web Crypto is unavailable in this browser.');
    return api;
  }

  function toBase64(bytes) {
    var text = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return global.btoa(text);
  }

  function fromBase64(value) {
    var text = global.atob(String(value || ''));
    var bytes = new Uint8Array(text.length);
    for (var i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
    return bytes;
  }

  function randomBytes(length) {
    var bytes = new Uint8Array(length);
    global.crypto.getRandomValues(bytes);
    return bytes;
  }

  async function deriveKey(password, salt, iterations) {
    var material = await subtle().importKey(
      'raw',
      encoder.encode(String(password)),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return subtle().deriveKey(
      { name: 'PBKDF2', salt: salt, iterations: iterations, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function seal(password, payload) {
    if (!password) throw new Error('A password is required.');
    var salt = randomBytes(16);
    var iv = randomBytes(12);
    var key = await deriveKey(password, salt, ITERATIONS);
    var plain = encoder.encode(JSON.stringify(payload));
    var sealed = await subtle().encrypt({ name: 'AES-GCM', iv: iv }, key, plain);
    return {
      v: 1,
      kdf: 'PBKDF2-SHA256',
      iter: ITERATIONS,
      salt: toBase64(salt),
      iv: toBase64(iv),
      ct: toBase64(new Uint8Array(sealed))
    };
  }

  async function open(password, vault) {
    if (!vault || Number(vault.v) !== 1) throw new Error('This saved account has an unknown format.');
    var iterations = Number(vault.iter);
    if (!Number.isFinite(iterations) || iterations < 10000 || iterations > 2000000) {
      throw new Error('This saved account has invalid settings.');
    }
    var key = await deriveKey(password, fromBase64(vault.salt), iterations);
    var plain = await subtle().decrypt(
      { name: 'AES-GCM', iv: fromBase64(vault.iv) },
      key,
      fromBase64(vault.ct)
    );
    return JSON.parse(decoder.decode(plain));
  }

  global.ClaydVault = {
    iterations: ITERATIONS,
    seal: seal,
    open: open
  };
})(typeof window !== 'undefined' ? window : globalThis);
