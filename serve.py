#!/usr/bin/env python3
"""Static dev server for Pitcher.

  ./serve.py                 # http://localhost:8000 (fine on the same machine or via an SSH tunnel)
  ./serve.py --https         # https://<this-host>:8443 with a self-signed cert, for other machines

Browsers only give microphone access on https:// or localhost, so opening
http://<ip>:8000 from another machine will not work. With --https, accept
the certificate warning once in the browser.
"""
import argparse
import http.server
import os
import socket
import ssl
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
CERT_DIR = os.path.join(HERE, '.cert')


def ensure_cert():
    cert, key = os.path.join(CERT_DIR, 'cert.pem'), os.path.join(CERT_DIR, 'key.pem')
    if not (os.path.exists(cert) and os.path.exists(key)):
        os.makedirs(CERT_DIR, exist_ok=True)
        host = socket.gethostname()
        subprocess.run([
            'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '825',
            '-keyout', key, '-out', cert, '-subj', f'/CN={host}',
            '-addext', f'subjectAltName=DNS:{host},DNS:localhost,IP:127.0.0.1',
        ], check=True, capture_output=True)
    return cert, key


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--https', action='store_true', help='serve over HTTPS with a self-signed certificate')
    ap.add_argument('--port', type=int, help='port (default 8000, or 8443 with --https)')
    ap.add_argument('--bind', default='0.0.0.0')
    args = ap.parse_args()
    port = args.port or (8443 if args.https else 8000)

    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=HERE, **kw)
    httpd = http.server.ThreadingHTTPServer((args.bind, port), handler)
    scheme = 'http'
    if args.https:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(*ensure_cert())
        httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
        scheme = 'https'
    print(f'Serving {HERE} at {scheme}://{socket.gethostname()}:{port}/  (Ctrl-C to stop)', flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
