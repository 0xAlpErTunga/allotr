# The trained reading model (a Hugging Face folder with a BertForSequenceClassification of 2 layers x 128) -> reader.bin, its word pieces in
# the order of words.bin.   python export-reader.py <model folder> <vocab.txt> <words.bin> <reader.bin>
import struct, sys
import numpy as np
from transformers import BertForSequenceClassification


def pieces_of(words_bin):
    b = open(words_bin, "rb").read()
    n, dims, size = struct.unpack("<III", b[4:16])
    return b[16 : 16 + size].decode().split("\n")


def floats(a):
    return a.astype("<f4").tobytes()


def panels(w):  # torch keeps (out, in); reader.c wants eight outputs at a time, one row per input
    return w.T.astype("<f4").reshape(w.shape[1], -1, 8).transpose(1, 0, 2).tobytes()


folder, vocab_file, words_bin, out = sys.argv[1:5]
model = BertForSequenceClassification.from_pretrained(folder).eval()
sd = {k: v.detach().float().numpy() for k, v in model.state_dict().items()}
vocab = {line.rstrip("\n"): i for i, line in enumerate(open(vocab_file, encoding="utf8"))}

vectors = sd["bert.embeddings.word_embeddings.weight"][[vocab["[CLS]"], vocab["[SEP]"]] + [vocab[p] for p in pieces_of(words_bin)]]
scale = np.abs(vectors).max(1) / 127
small = np.clip(np.round(vectors / scale[:, None]), -127, 127).astype(np.int8)

weights = [floats(sd["bert.embeddings.LayerNorm.weight"]), floats(sd["bert.embeddings.LayerNorm.bias"])]
for layer in range(model.config.num_hidden_layers):
    for part in ("attention.self.query", "attention.self.key", "attention.self.value", "attention.output.dense", "attention.output.LayerNorm", "intermediate.dense", "output.dense", "output.LayerNorm"):
        name = f"bert.encoder.layer.{layer}.{part}"
        weights.append((floats if "LayerNorm" in part else panels)(sd[name + ".weight"]))
        weights.append(floats(sd[name + ".bias"]))
weights += [panels(sd["bert.pooler.dense.weight"]), floats(sd["bert.pooler.dense.bias"]), floats(sd["classifier.weight"].reshape(-1)), floats(sd["classifier.bias"].reshape(-1)[:1])]
weights = b"".join(weights)

places = sd["bert.embeddings.position_embeddings.weight"][:160]
sides = sd["bert.embeddings.token_type_embeddings.weight"]
with open(out, "wb") as f:
    f.write(b"ARM1" + struct.pack("<IIII", len(vectors), 128, 160, len(weights) // 4) + floats(scale) + floats(places) + floats(sides) + weights + small.tobytes())
