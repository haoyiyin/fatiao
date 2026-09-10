"""Mock-server proof for CloudEmbeddingModel (stdlib only)."""
import os
import sys
import json
import socket
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# stdlib only selfcheck; httpx/numpy are runtime deps of embed.py
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
from embed import CloudEmbeddingModel  # noqa: E402

def _vec_body(n):
    data = []
    for i in range(n):
        if i == 0:
            data.append({"embedding": [3.0, 4.0]})
        elif i == 1:
            data.append({"embedding": [0.0, 5.0]})
        else:
            data.append({"embedding": [1.0, 0.0]})
    return {"data": data}

class RecordingHandler(BaseHTTPRequestHandler):
    resp = (200, {"data": [{"embedding": [3.0, 4.0]}, {"embedding": [0.0, 5.0]}]})
    records = []  # shared: list of (path, auth_header, json_body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            body = {}
        path = self.path
        auth = self.headers.get("Authorization")
        RecordingHandler.records.append((path, auth, body))

        rv = RecordingHandler.resp
        if isinstance(rv, list):
            if rv:
                status, jbody = rv.pop(0)
            else:
                status, jbody = (200, {})
        elif callable(rv):
            status, jbody = rv(path, auth, body)
        else:
            status, jbody = rv

        if status in (200, 201):
            inp = body.get("input") if isinstance(body, dict) else None
            n = len(inp) if isinstance(inp, list) else 0
            if n:
                # deterministic sized response
                jbody = _vec_body(n)

        payload = json.dumps(jbody).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format, *args):
        pass

def _start_server():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), RecordingHandler)
    port = srv.server_address[1]
    return srv, port

def _free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p

def main():
    if "--serve" in sys.argv:
        RecordingHandler.records = []
        # deterministic responder for serve mode: generate based on input length
        RecordingHandler.resp = (200, _vec_body(2))
        srv = ThreadingHTTPServer(("127.0.0.1", 0), RecordingHandler)
        port = srv.server_address[1]
        print(f"SERVING {port}", flush=True)
        try:
            srv.serve_forever()
        except KeyboardInterrupt:
            pass
        return 0

    failures = 0

    def check(name, cond, detail=""):
        nonlocal failures
        if cond:
            print(f"PASS - {name}")
        else:
            print(f"FAIL - {name}" + (f": {detail}" if detail else ""))
            failures += 1

    # helper to create model pointing at server
    def make_model(port, api_key="sk-test-123", model="test-model"):
        return CloudEmbeddingModel(base_url=f"http://127.0.0.1:{port}", api_key=api_key, model=model)

    # --- test 1: path, model, input ---
    srv, port = _start_server()
    import threading
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        RecordingHandler.records.clear()
        RecordingHandler.resp = (200, _vec_body(2))
        m = make_model(port)
        try:
            m.encode(["hello", "world"])
        except Exception as e:
            check("1 POST path/model/input", False, f"encode raised {e}")
        else:
            if not RecordingHandler.records:
                check("1 POST path/model/input", False, "no request recorded")
            else:
                path, auth, body = RecordingHandler.records[0]
                ok = path == "/v1/embeddings" and body.get("model") == "test-model" and body.get("input") == ["hello", "world"]
                check("1 POST path/model/input", ok, f"got path={path} body={body}")

        # --- test 2: auth header ---
        RecordingHandler.records.clear()
        RecordingHandler.resp = (200, _vec_body(1))
        m2 = make_model(port, api_key="sk-test-123")
        m2.encode(["x"])
        auth_present = RecordingHandler.records[0][1] == "Bearer sk-test-123"
        check("2 auth present when key set", auth_present, f"got {RecordingHandler.records[0][1]!r}")

        RecordingHandler.records.clear()
        RecordingHandler.resp = (200, _vec_body(1))
        m3 = make_model(port, api_key="")
        m3.encode(["x"])
        auth_absent = RecordingHandler.records[0][1] is None
        check("2 auth absent when key empty", auth_absent, f"got {RecordingHandler.records[0][1]!r}")

        # --- test 3: normalization ---
        RecordingHandler.records.clear()
        RecordingHandler.resp = (200, _vec_body(2))
        m4 = make_model(port)
        vecs = m4.encode(["a", "b"])
        # expected unit normalized
        ok3 = False
        detail3 = f"got {vecs}"
        try:
            # vecs is list of lists
            import math
            e0 = [0.6, 0.8]
            e1 = [0.0, 1.0]
            def close(a, b):
                return abs(a - b) < 1e-6
            if len(vecs) == 2 and len(vecs[0]) == 2 and len(vecs[1]) == 2:
                ok3 = close(vecs[0][0], e0[0]) and close(vecs[0][1], e0[1]) and close(vecs[1][0], e1[0]) and close(vecs[1][1], e1[1])
            else:
                ok3 = False
        except Exception as e:
            detail3 = str(e)
        check("3 normalized vectors", ok3, detail3)

        # --- test 4: batch split 70 -> 2 requests ---
        RecordingHandler.records.clear()
        RecordingHandler.resp = (200, _vec_body(1))  # will be overridden deterministically per batch
        m5 = make_model(port)
        inputs70 = [f"t{i}" for i in range(70)]
        vecs70 = m5.encode(inputs70)
        ok4 = len(RecordingHandler.records) == 2 and len(vecs70) == 70
        # also check batch sizes 64+6
        if len(RecordingHandler.records) == 2:
            b0 = RecordingHandler.records[0][2].get("input")
            b1 = RecordingHandler.records[1][2].get("input")
            ok4 = ok4 and isinstance(b0, list) and isinstance(b1, list) and len(b0) == 64 and len(b1) == 6
            detail4 = f"records={len(RecordingHandler.records)} lens={[len(b0) if isinstance(b0,list) else -1, len(b1) if isinstance(b1,list) else -1]} out={len(vecs70)}"
        else:
            detail4 = f"records={len(RecordingHandler.records)} out={len(vecs70) if isinstance(vecs70,list) else '?' }"
        check("4 batch split 70 -> 64+6", ok4, detail4)

        # --- test 5: retry 500 then 200 ---
        RecordingHandler.records.clear()
        RecordingHandler.resp = [(500, {}), (200, _vec_body(2))]
        m6 = make_model(port)
        try:
            vecs_retry = m6.encode(["a", "b"])
            ok5 = len(RecordingHandler.records) == 2 and len(vecs_retry) == 2
            check("5 retry 500 then 200", ok5, f"records={len(RecordingHandler.records)} vecs={vecs_retry}")
        except Exception as e:
            check("5 retry 500 then 200", False, f"raised {e}")

        # --- test 6: 401 error mapping, no key leak ---
        RecordingHandler.records.clear()
        RecordingHandler.resp = (401, {"error": "unauthorized"})
        m7 = make_model(port, api_key="sk-test-123")
        try:
            m7.encode(["x"])
            check("6 401 raises E_KB_EMBED_CLOUD no key leak", False, "no exception")
        except RuntimeError as e:
            msg = str(e)
            ok6 = "E_KB_EMBED_CLOUD" in msg and "sk-test-123" not in msg
            check("6 401 raises E_KB_EMBED_CLOUD no key leak", ok6, f"msg={msg!r}")
        except Exception as e:
            check("6 401 raises E_KB_EMBED_CLOUD no key leak", False, f"wrong exc {type(e).__name__}: {e}")

        # --- test 7: connection refused ---
        # allocate fresh free port with nothing listening
        refused_port = _free_port()
        m8 = CloudEmbeddingModel(base_url=f"http://127.0.0.1:{refused_port}", api_key="sk-test-123", model="test-model")
        try:
            m8.encode(["x"])
            check("7 connection refused raises E_KB_EMBED_CLOUD", False, "no exception")
        except RuntimeError as e:
            msg = str(e)
            ok7 = "E_KB_EMBED_CLOUD" in msg
            check("7 connection refused raises E_KB_EMBED_CLOUD", ok7, f"msg={msg!r}")
        except Exception as e:
            check("7 connection refused raises E_KB_EMBED_CLOUD", False, f"wrong exc {type(e).__name__}: {e}")

    finally:
        srv.shutdown()
        srv.server_close()

    print()
    if failures == 0:
        print("ALL PASS (7/7)")
        return 0
    else:
        print(f"{failures} test(s) FAILED")
        return 1

if __name__ == "__main__":
    sys.exit(main())
