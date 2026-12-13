# python3 -I animate.py <still.png> <out-basename> <W> <H> [options as key=value]
# Turns a FLUX still into a seamless 8 s grey loop (H.264 + VP9), the way the Vantyx loops are made.
# Every motion is periodic in the loop length, so there is no seam:
#   breathe   the camera eases in and out
#   flicker   the brightest areas (lanterns, lamps) flicker
#   pulse=x,y a lighthouse lamp at (x, y) in 0..1 flashes as the light turns (twice per loop)
#   rain=n    n rain streaks fall across the frame
#   sea=y     rows below y (0..1) ripple sideways like water; seaamp sets the strength in px
#   flash     two lightning flashes per loop
#   quiet=x,y,r  darken a corner (for the headline): a soft dark disc centred at (x, y) with radius r
import sys, os, subprocess, numpy as np
from PIL import Image, ImageFilter, ImageDraw
src, outb, W, H = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
opt = dict(a.split("=", 1) if "=" in a else (a, "1") for a in sys.argv[5:])
FPS, L = 30, 8.0; N = int(FPS * L); TAU = 2 * np.pi
rng = np.random.default_rng(4663)
im = Image.open(src).convert("L")
s = max((W * 1.08) / im.width, (H * 1.08) / im.height)
big = im.resize((int(im.width * s), int(im.height * s)), Image.LANCZOS)
BW, BH = big.size
base = (np.asarray(big, np.float32) / 255) ** float(opt.get("gamma", 1.25))
if "quiet" in opt:
    qx, qy, qr = map(float, opt["quiet"].split(","))
    yy, xx = np.mgrid[0:BH, 0:BW]; d = np.hypot(xx / BW - qx, (yy / BH - qy) * BH / BW)
    base *= (0.3 + 0.7 * np.clip(d / qr, 0, 1) ** 1.6)
light = np.asarray(big.point(lambda v: 255 if v > 200 else 0).filter(ImageFilter.GaussianBlur(30)), np.float32) / 255
light /= max(1e-3, light.max())
fl = [(int(rng.integers(3, 9)), rng.random() * TAU, .5 ** k) for k in range(4)]
pulse = None
if "pulse" in opt:
    px, py = map(float, opt["pulse"].split(",")); yy, xx = np.mgrid[0:BH, 0:BW]
    pulse = np.exp(-(((xx / BW - px) * BW / BH) ** 2 + (yy / BH - py) ** 2) / 0.0035).astype(np.float32)
R = int(opt.get("rain", 0))
rx, ry, rl, rs = rng.random(R) * (BW + 200) - 100, rng.random(R), 10 + rng.random(R) * 26, rng.integers(2, 5, R)
seaY = float(opt.get("sea", 2)); seaA = float(opt.get("seaamp", 2.5))
tmp = outb + "_frames"; os.makedirs(tmp, exist_ok=True)
for i in range(N):
    t = i / N
    img = base.copy()
    if "flicker" in opt:
        f = sum(a * np.sin(TAU * k * t + p) for k, p, a in fl) / 1.9
        img = img * (1 + 0.25 * light * f) + 0.04 * light * (0.5 + 0.5 * np.sin(TAU * 5 * t))
    if pulse is not None:
        k = np.clip(np.cos(TAU * 2 * t), 0, 1) ** 6
        img = img + 0.9 * pulse * k + 0.12 * pulse
    if "flash" in opt:
        k = sum(np.exp(-((t - c) * 60) ** 2) for c in (0.31, 0.34, 0.78))
        img = img * (1 + 0.7 * k) + 0.1 * k
    if seaY < 1:
        y0 = int(seaY * BH); rows = np.arange(y0, BH)
        depth = (rows - y0) / max(1, BH - y0)
        sh = np.round(seaA * (0.3 + depth) * np.sin(TAU * (t * 2 + rows * 0.045 * (1.4 - depth)))).astype(int)
        for r, d in zip(rows, sh):
            if d: img[r] = np.roll(img[r], d)
    fr = Image.fromarray((np.clip(img, 0, 1) * 255).astype(np.uint8))
    if R:
        dr = ImageDraw.Draw(fr)
        for x, y0, l, sp in zip(rx, ry, rl, rs):
            y = ((y0 + t * sp) % 1.0) * (BH + 60) - 30; x2 = x - 0.28 * y
            dr.line([(x2, y), (x2 - 0.28 * l, y + l)], fill=210, width=1)
    if "breathe" in opt:
        z = 1.0 + 0.035 * (0.5 - 0.5 * np.cos(TAU * t)); pan = 0.01 * np.sin(TAU * t)
    else:
        z, pan = 1.0, 0.0
    cw, ch = BW / z / 1.08, BH / z / 1.08
    cx, cy = BW / 2 + pan * BW, BH / 2
    fr.crop((int(cx - cw / 2), int(cy - ch / 2), int(cx + cw / 2), int(cy + ch / 2))).resize((W, H), Image.LANCZOS).save(f"{tmp}/{i:04d}.jpg", quality=92)
run = lambda *a: subprocess.run(["ffmpeg", "-v", "error", "-y", "-framerate", str(FPS), "-i", f"{tmp}/%04d.jpg", *a], check=True)
run("-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", opt.get("crf264", "27"), "-preset", "slow", "-movflags", "+faststart", "-an", outb + ".mp4")
# VP9 dropped: H.264 came out smaller for these loops
for f in os.listdir(tmp): os.remove(os.path.join(tmp, f))
os.rmdir(tmp); print("ok", outb, N, "frames")
