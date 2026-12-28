"""Render the SwiftGet toolbar icons (pure Python, no dependencies)."""
import struct, zlib, sys, os

def png(path, size, pixels):
    raw = b''.join(b'\x00' + bytes(pixels[y*size*4:(y+1)*size*4]) for y in range(size))
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    data = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)) \
        + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    open(path, 'wb').write(data)

def inside_rounded(x, y, r):
    # unit square [0,1] with corner radius r
    cx = min(max(x, r), 1 - r); cy = min(max(y, r), 1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r

def in_arrow(x, y):
    # shaft
    if 0.42 <= x <= 0.58 and 0.20 <= y <= 0.52: return True
    # head: triangle from (0.24,0.46) (0.76,0.46) (0.5,0.72)
    if 0.46 <= y <= 0.72:
        half = 0.26 * (0.72 - y) / 0.26
        if abs(x - 0.5) <= half: return True
    # base bar
    if 0.24 <= x <= 0.76 and 0.77 <= y <= 0.85: return True
    return False

def render(size):
    ss = 4
    px = []
    for py in range(size):
        for pxx in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    x = (pxx + (sx + .5) / ss) / size
                    y = (py + (sy + .5) / ss) / size
                    if not inside_rounded(x, y, 0.22):
                        continue
                    if in_arrow(x, y):
                        c = (255, 255, 255)
                    else:
                        t = y
                        c = (int(26 + (13 - 26) * t), int(115 + (71 - 115) * t), int(232 + (161 - 232) * t))
                    acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]; acc[3] += 255
            n = ss * ss
            a = acc[3] / n
            if a:
                cov = acc[3] / 255
                px += [int(acc[0] / cov), int(acc[1] / cov), int(acc[2] / cov), int(a)]
            else:
                px += [0, 0, 0, 0]
    return px

out = sys.argv[1]
for s in (16, 32, 48, 128):
    png(os.path.join(out, f'icon{s}.png'), s, render(s))
print('ok')
