import os
import socket

HOST = os.environ.get("REDIS_HOST", "redis")
PORT = 6379
TIMEOUT_SEC = 3.0


def _read_line(reader):
    line = reader.readline()
    if not line:
        raise RuntimeError("redis connection closed")
    return line


def _parse_reply(reader):
    line = _read_line(reader)
    prefix = line[:1]
    payload = line[1:].rstrip(b"\r\n")
    if prefix == b"+":
        return payload.decode("utf-8")
    if prefix == b"-":
        raise RuntimeError(payload.decode("utf-8"))
    if prefix == b":":
        return int(payload)
    if prefix == b"$":
        length = int(payload)
        if length < 0:
            return None
        body = reader.read(length)
        reader.read(2)
        return body.decode("utf-8")
    if prefix == b"*":
        count = int(payload)
        if count < 0:
            return None
        return [_parse_reply(reader) for _ in range(count)]
    raise RuntimeError("unsupported redis reply")


def redis_cmd(*parts):
    assert len(parts) >= 1, "redis command needs a name"
    assert len(parts) <= 16, "redis command is bounded"
    encoded = [str(part).encode("utf-8") for part in parts]
    chunks = [f"*{len(encoded)}\r\n".encode("utf-8")]
    for item in encoded:
        assert len(item) <= 8192, "redis argument is bounded"
        chunks.append(f"${len(item)}\r\n".encode("utf-8"))
        chunks.append(item)
        chunks.append(b"\r\n")
    with socket.create_connection((HOST, PORT), timeout=TIMEOUT_SEC) as sock:
        sock.settimeout(TIMEOUT_SEC)
        sock.sendall(b"".join(chunks))
        reader = sock.makefile("rb")
        return _parse_reply(reader)
