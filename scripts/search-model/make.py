"""Makes apps/mcp/src/search/words.bin. README.md in this folder says what it is and which files it needs."""
import argparse, json, os, random, re, struct
import numpy as np, onnxruntime as ort, scipy.sparse as sp
from tokenizers import Tokenizer

a = argparse.ArgumentParser()
for f in ("model", "listings", "wordnet", "out"): a.add_argument("--" + f, required=True)
a.add_argument("--dims", type=int, default=128)
o = a.parse_args(); random.seed(1)
tk = Tokenizer.from_file(os.path.join(o.model, "tokenizer.json"))
net = ort.InferenceSession(os.path.join(o.model, "model.onnx"), providers=["CPUExecutionProvider"])
vocab = [l.rstrip("\n") for l in open(os.path.join(o.model, "vocab.txt"), encoding="utf8")]


def teacher(texts, longest, batch=128):
    """The sentence model's unit vector for each text."""
    tk.enable_truncation(longest); tk.enable_padding()
    out = np.zeros((len(texts), 384), np.float32); order = np.argsort([len(t) for t in texts])
    for i in range(0, len(texts), batch):
        ix = order[i:i + batch]; e = tk.encode_batch([texts[j] for j in ix])
        ids = np.array([x.ids for x in e], np.int64); m = np.array([x.attention_mask for x in e], np.int64)
        h = net.run(None, {"input_ids": ids, "attention_mask": m, "token_type_ids": np.zeros_like(ids)})[0]
        v = (h * m[..., None]).sum(1) / m.sum(1, keepdims=True); out[ix] = v / np.linalg.norm(v, axis=1, keepdims=True)
    return out


# ── The texts ──
words = lambda s: re.sub(r"\s+", " ", re.sub(r"[^\w\s.,/&+-]", " ", s or "")).strip()
def listing_text(x):  # the same as listingText in engine.ts
    path = re.sub(r"^https://[^/]+", "", x["url"]); path = re.sub(r"[/_\-.:]+", " ", re.sub(r"\b(api|v\d|x402|paid)\b", "", path)).strip()
    return f"{words(x.get('name'))}. {path}. {words(x.get('description'))[:420]}. {', '.join(words(t) for t in x.get('tags') or [])}"
L = json.load(open(o.listings, encoding="utf8"))
long = list(dict.fromkeys(listing_text(x) for x in L))
def some(xs, n): xs = sorted(set(xs)); random.shuffle(xs); return xs[:n]
short = some([t.strip() for x in L for t in x.get("tags") or [] if 2 < len(t) < 60] + [x["name"] for x in L if x.get("name")], 26000)
short += some([s for s in (re.split(r"[.:;—]", x.get("description") or "")[0][:140] for x in L) if len(s) > 12], 14000)
wn = []
for f in ("noun", "verb", "adj", "adv"):
    for l in open(os.path.join(o.wordnet, "data." + f), encoding="utf8"):
        if l.startswith(" "): continue
        p = l.split(); n = int(p[3], 16); names = [p[4 + 2 * k].replace("_", " ") for k in range(min(n, 3))]; gloss = l.split("| ")[1].strip()
        wn += [names[0] + ": " + gloss.split(";")[0][:120], *names[1:], *re.findall(r'"([^"]{12,120})"', gloss)]
short += some(wn, 45000)
D, S, V = teacher(long, 96), teacher(short, 40), teacher([v.removeprefix("##") for v in vocab], 8)

# ── Vectors whose weighted mean gives the teacher's vector ──
tk.no_truncation(); tk.no_padding(); nv = len(vocab)
bags = lambda X, n: [[i for i in e.ids if i > 999][:n] for e in tk.encode_batch(X, add_special_tokens=False)]
bd, bs = bags(long, 120), bags(short, 40)
df = np.ones(nv)
for b in bd + bs: df[list(set(b))] += 1
weight = 1e-3 / (1e-3 + df / df.sum())  # frequent pieces say little
def mat(B):
    r, c, v = [], [], []
    for i, b in enumerate(B):
        if b: w = weight[b]; r += [i] * len(b); c += b; v += list(w / w.sum())
    return sp.csr_matrix((v, (r, c)), shape=(len(B), nv), dtype=np.float32)
A = np.vstack([D[::2], S]); _, Q = np.linalg.eigh(A.T @ A); P = Q[:, ::-1][:, :256]  # the directions that matter, the strongest first
X = sp.vstack([mat(bd), mat(bs) * np.sqrt(2)]).tocsr(); XT = X.T.tocsr()
W0 = 0.75 * V @ P; lam = 0.15  # pieces that hardly occur stay near what the teacher says about the piece alone
rhs = XT @ (np.vstack([D @ P, S @ P * np.sqrt(2)]) - X @ W0)
M = 1 / (np.asarray(XT.multiply(XT).sum(1)).ravel() + lam)[:, None]
W = np.zeros_like(rhs); r = rhs.copy(); z = M * r; d = z.copy(); rz = (r * z).sum(0)
for _ in range(60):  # conjugate gradients, every column on its own
    q = XT @ (X @ d) + lam * d; k = rz / ((d * q).sum(0) + 1e-12); W += k * d; r -= k * q; z = M * r; n = (r * z).sum(0); d = z + n / (rz + 1e-12) * d; rz = n
W += W0

# ── The file (text.ts reads it) ──
def wanted(i, w):
    w = w.removeprefix("##"); return i >= 996 and w and not w.startswith("[") and w.isalnum() and not re.search("[\u0600-\uffff]", w)
keep = [i for i, w in enumerate(vocab) if wanted(i, w)]
T = W[keep][:, :o.dims]; top = np.abs(T).max(1); top[top == 0] = 1
names = "\n".join(vocab[i] for i in keep).encode()
with open(o.out, "wb") as f:
    f.write(b"AWM1" + struct.pack("<III", len(keep), o.dims, len(names)) + names + (top / 127 * weight[keep]).astype("<f4").tobytes() + np.round(T / top[:, None] * 127).astype(np.int8).tobytes())
