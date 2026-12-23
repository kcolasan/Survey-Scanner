# Run from a folder holding mnist/*.gz (the four MNIST files). Writes digits.bin for web/.
# Trains a small digit classifier on MNIST with augmentation that mimics scanned survey handwriting:
# thin or thick strokes, black-and-white scans, slant, size and position jitter. Exports raw float32 weights.
import gzip, numpy as np, torch, torch.nn as nn, torch.nn.functional as F, time, sys
torch.manual_seed(0); np.random.seed(0)
torch.set_num_threads(4)
def load(f, off): return np.frombuffer(gzip.open(f).read(), np.uint8, offset=off)
Xtr = load('mnist/train-images-idx3-ubyte.gz', 16).reshape(-1, 1, 28, 28); ytr = load('mnist/train-labels-idx1-ubyte.gz', 8)
Xte = load('mnist/t10k-images-idx3-ubyte.gz', 16).reshape(-1, 1, 28, 28); yte = load('mnist/t10k-labels-idx1-ubyte.gz', 8)
Xtr = torch.tensor(Xtr, dtype=torch.float32) / 255; ytr = torch.tensor(ytr, dtype=torch.long)
Xte = torch.tensor(Xte, dtype=torch.float32) / 255; yte = torch.tensor(yte, dtype=torch.long)

class Net(nn.Module):
    def __init__(s):
        super().__init__()
        s.c1 = nn.Conv2d(1, 16, 3, padding=1); s.c2 = nn.Conv2d(16, 16, 3, padding=1)
        s.c3 = nn.Conv2d(16, 32, 3, padding=1); s.c4 = nn.Conv2d(32, 32, 3, padding=1)
        s.f1 = nn.Linear(32 * 7 * 7, 64); s.f2 = nn.Linear(64, 10)
    def forward(s, x):
        x = F.relu(s.c1(x)); x = F.max_pool2d(F.relu(s.c2(x)), 2)
        x = F.relu(s.c3(x)); x = F.max_pool2d(F.relu(s.c4(x)), 2)
        x = F.relu(s.f1(x.flatten(1))); return s.f2(x)

def augment(x, y=None):
    n = x.shape[0]
    ang = (torch.rand(n) - 0.5) * 0.5; sh = (torch.rand(n) - 0.5) * 0.6
    sc = 0.85 + torch.rand(n) * 0.3; asp = 0.85 + torch.rand(n) * 0.3
    tx = (torch.rand(n) - 0.5) * 0.2; ty = (torch.rand(n) - 0.5) * 0.2
    c, s_ = torch.cos(ang), torch.sin(ang)
    th = torch.zeros(n, 2, 3)
    th[:, 0, 0] = c / sc * asp; th[:, 0, 1] = (-s_ + sh) / sc; th[:, 0, 2] = tx
    th[:, 1, 0] = s_ / sc; th[:, 1, 1] = c / sc; th[:, 1, 2] = ty
    g = F.affine_grid(th, x.shape, align_corners=False)
    x = F.grid_sample(x, g, align_corners=False, padding_mode='zeros')
    r = torch.rand(n, 1, 1, 1)
    thick = F.max_pool2d(x, 3, 1, 1); thin = -F.max_pool2d(-x, 2, 1, 0)
    thin = F.pad(thin, (0, 1, 0, 1))
    x = torch.where(r < 0.25, thick, torch.where(r < 0.45, thin * 1.6, x)).clamp(0, 1)
    b = torch.rand(n, 1, 1, 1) < 0.3
    x = torch.where(b, (x > 0.35).float(), x)
    # some people put a slash through zero
    if y is not None:
        z = (y == 0) & (torch.rand(n) < 0.3)
        if z.any():
            k = int(z.sum()); yy = torch.arange(28).view(1, 28, 1).float(); xx = torch.arange(28).view(1, 1, 28).float()
            a = 0.6 + torch.rand(k, 1, 1) * 0.8; b = 14 - a * 14 + (torch.rand(k, 1, 1) - 0.5) * 4
            line = ((yy - (28 - (a * xx + b))).abs() < 1.2) & (xx > 5) & (xx < 23)
            x[z] = torch.maximum(x[z], line.unsqueeze(1).float())
    # specks and a stub of the underline
    x = (x + (torch.rand_like(x) < 0.004).float()).clamp(0, 1)
    return x

net = Net(); opt = torch.optim.Adam(net.parameters(), 2e-3)
E = int(sys.argv[1]) if len(sys.argv) > 1 else 8
sched = torch.optim.lr_scheduler.OneCycleLR(opt, 3e-3, total_steps=E * (60000 // 128 + 1))
for ep in range(E):
    t0 = time.time(); perm = torch.randperm(60000); net.train()
    for i in range(0, 60000, 128):
        idx = perm[i:i + 128]; y = ytr[idx]; x = augment(Xtr[idx], y)
        loss = F.cross_entropy(net(x), y, label_smoothing=0.05)
        opt.zero_grad(); loss.backward(); opt.step(); sched.step()
    net.eval()
    with torch.no_grad():
        acc = (net(Xte).argmax(1) == yte).float().mean().item()
        acca = (net(augment(Xte)).argmax(1) == yte).float().mean().item()
    print(ep, round(loss.item(), 3), 'test', round(acc, 4), 'aug-test', round(acca, 4), round(time.time() - t0), 's', flush=True)
torch.save(net.state_dict(), 'digits.pt')
w = np.concatenate([p.detach().numpy().ravel() for p in net.parameters()]).astype(np.float32)
w.tofile('digits.bin'); print('params', w.size, [tuple(p.shape) for p in net.parameters()])
