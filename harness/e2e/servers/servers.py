"""Throwaway FTP and SFTP servers, bound to 127.0.0.1 only.

Usage: python servers.py <folder> [<ftp port> <sftp port>]. Uses free ports if none
are given and prints "ready <ftp port> <sftp port>" once listening. When a file
called "drop" appears in the folder, every connection is closed, as servers do
with those that are idle for a long time.
"""
import os, socket, sys, threading, logging
import paramiko
from paramiko import SFTPServer, SFTPAttributes, SFTPHandle, SFTP_OK
from pyftpdlib.authorizers import DummyAuthorizer
from pyftpdlib.handlers import FTPHandler
from pyftpdlib.servers import FTPServer

ROOT = sys.argv[1]
FTP_PORT, SFTP_PORT = map(int, sys.argv[2:4]) if len(sys.argv) > 3 else (0, 0)
FTP_ROOT, SFTP_ROOT = os.path.join(ROOT, "ftp"), os.path.join(ROOT, "sftp")
os.makedirs(FTP_ROOT, exist_ok=True)
os.makedirs(SFTP_ROOT, exist_ok=True)
logging.disable(logging.CRITICAL)
HOST_KEY = paramiko.RSAKey.generate(2048)


class Auth(paramiko.ServerInterface):
    def check_auth_password(self, user, password):
        return paramiko.AUTH_SUCCESSFUL if (user, password) == ("tester", "tester") else paramiko.AUTH_FAILED

    def check_auth_publickey(self, user, key):
        allowed = os.path.join(ROOT, "key.pub")
        ok = os.path.exists(allowed) and open(allowed).read().split()[1] == key.get_base64()
        return paramiko.AUTH_SUCCESSFUL if ok else paramiko.AUTH_FAILED

    def get_allowed_auths(self, user):
        return "password,publickey"

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED


def guard(fn):
    def wrapped(*a):
        try:
            return fn(*a)
        except OSError as e:
            return SFTPServer.convert_errno(e.errno)

    return wrapped


class Files(paramiko.SFTPServerInterface):
    def real(self, p):
        return SFTP_ROOT + self.canonicalize(p).replace("/", os.sep)

    @guard
    def list_folder(self, p):
        d = self.real(p)
        return [SFTPAttributes.from_stat(os.stat(os.path.join(d, n)), n) for n in os.listdir(d)]

    @guard
    def stat(self, p):
        return SFTPAttributes.from_stat(os.stat(self.real(p)))

    lstat = stat

    @guard
    def open(self, p, flags, attr):
        fd = os.open(self.real(p), flags | getattr(os, "O_BINARY", 0), 0o666)
        mode = "wb" if flags & os.O_WRONLY else "r+b" if flags & os.O_RDWR else "rb"
        f = os.fdopen(fd, mode)
        h = SFTPHandle(flags)
        h.readfile = h.writefile = f
        return h

    @guard
    def remove(self, p):
        os.remove(self.real(p))
        return SFTP_OK

    @guard
    def rename(self, a, b):
        os.rename(self.real(a), self.real(b))
        return SFTP_OK

    @guard
    def chattr(self, p, attr):
        if attr._flags & attr.FLAG_AMTIME:
            os.utime(self.real(p), (attr.st_atime, attr.st_mtime))
        return SFTP_OK

    @guard
    def mkdir(self, p, attr):
        os.mkdir(self.real(p))
        return SFTP_OK

    @guard
    def rmdir(self, p):
        os.rmdir(self.real(p))
        return SFTP_OK


connections = []


listener = socket.socket()
listener.bind(("127.0.0.1", SFTP_PORT))
listener.listen()


def serve_sftp():
    while True:
        conn, _ = listener.accept()
        t = paramiko.Transport(conn)
        connections.append(t)
        t.add_server_key(HOST_KEY)
        t.set_subsystem_handler("sftp", SFTPServer, Files)
        try:
            t.start_server(server=Auth())
        except Exception as e:
            print("sftp:", e, flush=True)


threading.Thread(target=serve_sftp, daemon=True).start()
authorizer = DummyAuthorizer()
authorizer.add_user("tester", "tester", FTP_ROOT, perm="elradfmwMT")
FTPHandler.authorizer = authorizer
server = FTPServer(("127.0.0.1", FTP_PORT), FTPHandler)


def drop_connections():
    order = os.path.join(ROOT, "drop")
    if not os.path.exists(order):
        return
    os.remove(order)
    while connections:
        connections.pop().close()
    for handler in list(server.ioloop.socket_map.values()):
        if isinstance(handler, FTPHandler):
            handler.close()


server.ioloop.call_every(0.2, drop_connections)
print("ready", server.address[1], listener.getsockname()[1], flush=True)
server.serve_forever()
