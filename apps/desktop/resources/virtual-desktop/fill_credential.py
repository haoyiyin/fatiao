#!/usr/bin/env python3
# fill_credential.py — stdin-only Chromium login credential fill helper.
#
# Reads one JSON payload from stdin:
#   { username, password, domains, usernameSelector?, passwordSelector?, submit? }
# Never reads secrets from argv or env, never touches the X11 clipboard, and
# never prints secret material to stdout/stderr. Talks only to the loopback
# Chromium CDP endpoint (127.0.0.1:9222), verifies the active page URL against
# the credential's allowlisted domains BEFORE connecting, then fills the inputs
# through a minimal RFC 6455 loopback WebSocket.

import base64
import hashlib
import json
import os
import re
import socket
import struct
import sys
import urllib.parse
import urllib.request

CDP_HTTP_URL = "http://127.0.0.1:9222/json"
REDACTION_MARKER = "[REDACTED]"
LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$")


def is_localhost_hostname(host):
    if not isinstance(host, str):
        return False
    value = host.strip().lower()
    return value in ("localhost", "127.0.0.1", "::1", "[::1]")


def _is_valid_hostname(host):
    if not host or len(host) > 253:
        return False
    if host.startswith("[") or host.endswith("]"):
        if not (host.startswith("[") and host.endswith("]")):
            return False
        inner = host[1:-1]
        return ":" in inner and bool(re.match(r"^[0-9a-f:.]+$", inner))
    labels = host.split(".")
    if not labels:
        return False
    for label in labels:
        if len(label) == 0 or len(label) > 63:
            return False
        if not LABEL_RE.match(label):
            return False
    return True


def normalize_domain_rule(raw):
    if not isinstance(raw, str):
        return None
    value = raw.strip()
    if not value:
        return None
    if any(ch.isspace() for ch in value):
        return None
    if value == "::1":
        value = "[::1]"
    if value.startswith("["):
        value = value.lower()
        if not re.match(r"^\[[0-9a-f:.]+\]$", value) or ":" not in value:
            return None
        return value if _is_valid_hostname(value) else None
    value = value.lower()
    if value.endswith("."):
        value = value[:-1]
    if not value or value.endswith("."):
        return None
    if "://" in value:
        return None
    if re.search(r"[/?#@\\:]", value):
        return None
    if value == "*":
        return None
    if value.startswith("*."):
        rest = value[2:]
        if not rest or "*" in rest or rest.startswith(".") or rest.startswith("["):
            return None
        return "*." + rest if _is_valid_hostname(rest) else None
    if "*" in value:
        return None
    return value if _is_valid_hostname(value) else None


def _rule_matches_host(rule, host):
    if rule.startswith("*."):
        suffix = rule[1:]  # ".example.com"
        return len(host) > len(suffix) and host.endswith(suffix)
    return host == rule


def match_domain_url(raw_url, domains):
    """Mirror of domainMatch.ts#matchDomainUrl. Returns {ok, hostname|reason}."""
    if not isinstance(raw_url, str) or not raw_url.strip():
        return {"ok": False, "reason": "URL is empty"}
    if not isinstance(domains, list) or len(domains) == 0:
        return {"ok": False, "reason": "No allowed domains configured"}
    normalized = []
    for rule in domains:
        n = normalize_domain_rule(rule)
        if n:
            normalized.append(n)
    if not normalized:
        return {"ok": False, "reason": "No valid allowed domains configured"}

    try:
        parsed = urllib.parse.urlsplit(raw_url)
    except Exception:
        return {"ok": False, "reason": "Invalid URL"}
    if not parsed.scheme or parsed.netloc == "":
        return {"ok": False, "reason": "Invalid URL"}
    # urlsplit keeps userinfo inside netloc; reject it explicitly.
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return {"ok": False, "reason": "URL must not contain userinfo"}
    try:
        parsed_port = parsed.port
        _ = parsed_port
    except ValueError:
        return {"ok": False, "reason": "Invalid URL port"}
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        return {"ok": False, "reason": "URL has no hostname"}

    if not any(_rule_matches_host(rule, host) for rule in normalized):
        return {"ok": False, "reason": "Hostname %s is not in the allowed domains" % host}

    scheme = parsed.scheme.lower()
    if scheme == "https":
        return {"ok": True, "hostname": host}
    if scheme == "http":
        explicit_localhost = is_localhost_hostname(host) and host in normalized
        if not explicit_localhost:
            return {"ok": False, "reason": "HTTP is only allowed for an explicit localhost rule"}
        return {"ok": True, "hostname": host}
    return {"ok": False, "reason": "Unsupported URL scheme: %s:" % scheme}


def select_page_target(targets):
    """Pick the first active page target from Chromium's /json list."""
    if not isinstance(targets, list):
        return None
    for target in targets:
        if not isinstance(target, dict):
            continue
        if target.get("type") != "page":
            continue
        ws = target.get("webSocketDebuggerUrl")
        url = target.get("url")
        if isinstance(ws, str) and ws and isinstance(url, str):
            return target
    return None


def build_fill_js(payload):
    username = payload.get("username")
    password = payload.get("password")
    username_selector = payload.get("usernameSelector")
    password_selector = payload.get("passwordSelector")
    submit = payload.get("submit") is True
    return """
(() => {
  const USERNAME = %s;
  const PASSWORD = %s;
  const USER_SELECTOR = %s;
  const PASS_SELECTOR = %s;
  const SUBMIT = %s;
  const U_DEFAULT = 'input[autocomplete="username"], input[type="email"], input[name*="user" i], input[name*="email" i], input[name*="login" i], input[type="text"]';
  const P_DEFAULT = 'input[type="password"]';
  const find = (selector, fallback) => {
    if (selector) {
      try { const el = document.querySelector(selector); if (el) return el; } catch (e) {}
    }
    try { return document.querySelector(fallback); } catch (e) { return null; }
  };
  const setNativeValue = (el, value) => {
    if (!el) return false;
    try {
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      el.focus();
      if (desc && typeof desc.set === 'function') desc.set.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    } catch (e) { return false; }
  };
  const userEl = find(USER_SELECTOR, U_DEFAULT);
  const passEl = find(PASS_SELECTOR, P_DEFAULT);
  const filledUsername = setNativeValue(userEl, USERNAME);
  const filledPassword = setNativeValue(passEl, PASSWORD);
  let submitted = false;
  if (SUBMIT && (passEl || userEl)) {
    try {
      const form = (passEl && passEl.form) || (userEl && userEl.form) || null;
      let button = null;
      if (form) {
        button = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
      }
      if (button && typeof button.click === 'function') {
        button.click();
        submitted = true;
      } else if (form && typeof form.requestSubmit === 'function') {
        form.requestSubmit();
        submitted = true;
      } else if (form && typeof form.submit === 'function') {
        form.submit();
        submitted = true;
      }
    } catch (e) { submitted = false; }
  }
  return { filledUsername, filledPassword, submitted };
})()
""" % (
        json.dumps(username),
        json.dumps(password),
        json.dumps(username_selector if isinstance(username_selector, str) else None),
        json.dumps(password_selector if isinstance(password_selector, str) else None),
        "true" if submit else "false",
    )


def redact_secrets(text, secrets):
    if not isinstance(text, str) or not text:
        return text
    out = text
    variants = set()
    for secret in secrets or []:
        if not isinstance(secret, str) or len(secret) < 3:
            continue
        variants.add(secret)
        try:
            variants.add(urllib.parse.quote(secret, safe=""))
        except Exception:
            pass
        b64 = base64.b64encode(secret.encode("utf-8")).decode("ascii")
        variants.add(b64)
        unpadded = b64.rstrip("=")
        variants.add(unpadded)
        b64url = b64.replace("+", "-").replace("/", "_")
        variants.add(b64url)
        variants.add(b64url.rstrip("="))
    for variant in sorted((v for v in variants if v), key=len, reverse=True):
        if variant in out:
            out = out.replace(variant, REDACTION_MARKER)
    return out


def _validate_loopback_ws(ws_url):
    parsed = urllib.parse.urlsplit(ws_url)
    if parsed.scheme != "ws":
        raise ValueError("CDP websocket must use ws://")
    host = (parsed.hostname or "").lower()
    if host not in ("127.0.0.1", "localhost"):
        raise ValueError("CDP websocket must target loopback")
    port = parsed.port or 80
    if port <= 0 or port > 65535:
        raise ValueError("CDP websocket has an invalid port")
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query
    return host, port, path


class LoopbackWebSocket:
    def __init__(self, ws_url, timeout=5.0):
        host, port, path = _validate_loopback_ws(ws_url)
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        self.buf = b""
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        expected = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        request = (
            "GET %s HTTP/1.1\r\n"
            "Host: %s:%d\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n" % (path, host, port, key)
        )
        self.sock.sendall(request.encode("ascii"))
        header = self._read_until(b"\r\n\r\n", 16384)
        lines = header.decode("iso-8859-1").split("\r\n")
        if not lines or " 101 " not in (lines[0] + " "):
            raise RuntimeError("CDP websocket handshake failed")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        if headers.get("sec-websocket-accept") != expected:
            raise RuntimeError("CDP websocket accept mismatch")

    def _read_until(self, marker, limit):
        while marker not in self.buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("CDP websocket closed during handshake")
            self.buf += chunk
            if len(self.buf) > limit:
                raise RuntimeError("CDP websocket handshake too large")
        idx = self.buf.index(marker) + len(marker)
        out, self.buf = self.buf[:idx], self.buf[idx:]
        return out

    def _read_exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("CDP websocket closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send_text(self, text):
        payload = text.encode("utf-8")
        header = bytearray([0x81])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        mask = os.urandom(4)
        header.extend(mask)
        masked = bytes(payload[i] ^ mask[i % 4] for i in range(length))
        self.sock.sendall(bytes(header) + masked)

    def recv_text(self):
        while True:
            first = self._read_exact(2)
            opcode = first[0] & 0x0F
            masked = bool(first[1] & 0x80)
            length = first[1] & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else None
            payload = self._read_exact(length)
            if mask:
                payload = bytes(payload[i] ^ mask[i % 4] for i in range(length))
            if opcode == 0x8:
                raise RuntimeError("CDP websocket closed by server")
            if opcode == 0x9:
                self._send_control(0xA, payload)
                continue
            if opcode == 0x1:
                return payload.decode("utf-8", errors="replace")
            if opcode == 0xA:
                continue

    def _send_control(self, opcode, payload):
        header = bytearray([0x80 | opcode])
        length = len(payload)
        header.append(0x80 | length)
        mask = os.urandom(4)
        header.extend(mask)
        masked = bytes(payload[i] ^ mask[i % 4] for i in range(length))
        self.sock.sendall(bytes(header) + masked)

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


def _fetch_targets(cdp_http_url, timeout=3.0):
    req = urllib.request.Request(cdp_http_url, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read(1024 * 1024)
    return json.loads(raw.decode("utf-8"))


def run_fill(payload, cdp_http_url=CDP_HTTP_URL, timeout=5.0):
    if not isinstance(payload, dict):
        return {"ok": False, "error": "Invalid payload"}
    username = payload.get("username")
    password = payload.get("password")
    domains = payload.get("domains")
    if not isinstance(username, str) or not username:
        return {"ok": False, "error": "Username is required"}
    if not isinstance(password, str) or not password:
        return {"ok": False, "error": "Password is required"}
    if not isinstance(domains, list) or not domains:
        return {"ok": False, "error": "Allowed domains are required"}
    secrets = [password]
    try:
        targets = _fetch_targets(cdp_http_url, timeout=timeout)
        target = select_page_target(targets)
        if not target:
            return {"ok": False, "error": "No active Chromium page target found"}
        page_url = target.get("url")
        matched = match_domain_url(page_url, domains)
        if not matched.get("ok"):
            return {"ok": False, "error": "Page domain blocked: %s" % matched.get("reason")}
        ws = LoopbackWebSocket(target.get("webSocketDebuggerUrl"), timeout=timeout)
        try:
            js = build_fill_js(payload)
            message = {
                "id": 1,
                "method": "Runtime.evaluate",
                "params": {"expression": js, "returnByValue": True, "awaitPromise": True},
            }
            ws.send_text(json.dumps(message))
            response = json.loads(ws.recv_text())
            if response.get("error"):
                msg = response["error"].get("message", "CDP error")
                return {"ok": False, "error": "CDP evaluate failed: %s" % msg}
            result = response.get("result") or {}
            if result.get("exceptionDetails"):
                return {"ok": False, "error": "Page script threw during credential fill"}
            value = ((result.get("result") or {}).get("value")) or {}
            if not isinstance(value, dict):
                return {"ok": False, "error": "Page returned no fill result"}
            return {
                "ok": True,
                "domain": matched["hostname"],
                "filledUsername": value.get("filledUsername") is True,
                "filledPassword": value.get("filledPassword") is True,
                "submitted": value.get("submitted") is True,
            }
        finally:
            ws.close()
    except Exception as exc:
        return {"ok": False, "error": redact_secrets(str(exc), secrets)}


def main():
    raw = sys.stdin.read()
    secrets = []
    try:
        payload = json.loads(raw)
        if isinstance(payload, dict) and isinstance(payload.get("password"), str):
            secrets = [payload["password"]]
        result = run_fill(payload)
    except Exception as exc:
        result = {"ok": False, "error": redact_secrets(str(exc), secrets)}
    if not result.get("ok") and isinstance(result.get("error"), str):
        result["error"] = redact_secrets(result["error"], secrets)
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    sys.stdout.flush()
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
