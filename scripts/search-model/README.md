# The two small models of the seller search

## Words: `words.bin`

`apps/mcp/src/search/words.bin` holds one 128-number vector for each of 27,942 word pieces. The search (`apps/mcp/src/search/text.ts`) adds up the
vectors of a text's pieces, so no neural network runs on the server and no question leaves it.

`make.py` made it on 2026-12-31: the vectors are fitted (ridge regression) so that their weighted mean comes as close as possible to what the
sentence model all-MiniLM-L6-v2 says about the same text. The texts were the listings of the x402 Bazaar of that day (56,258), their names, tags and first
sentences, and definitions and examples from WordNet 3.0. The means agree with the sentence model's vectors with a cosine of 0.85 (listings) and 0.91
(short texts). It only has to be made again if the services sold over x402 change their vocabulary; new words made of known pieces keep working.

    pip install numpy scipy onnxruntime "tokenizers<1"
    python make.py --model <folder with model.onnx, tokenizer.json, vocab.txt> --listings listings.json --wordnet <folder with data.noun ...> --out words.bin

`listings.json` is a list of `{url, name, description, tags}`.

Sources: [all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2) (Apache 2.0) and
[WordNet 3.0](https://wordnet.princeton.edu/license-and-commercial-use) (WordNet license); neither is in this repository. See `NOTICE`.

On 2027-01-02 the vectors were trained further, with the same file size: so that the cosine of a question's and a listing's mean goes with what the
reading model below says about the two (about 39,000 short questions, 40 to 60 listings each). Measured with questions left out of the training, 94 of 100 useful
sellers are now among the first forty, 90 before. Last, 2,800 other wordings of the graded questions (whole sentences, long descriptions) were added.

## Reading: `reader.bin` and `reader.wasm`

`apps/mcp/src/search/reader.ts` reads the best few dozen listings together with the question and says how well each answers it. The model is a BERT with
two layers of 128 numbers (4.3 million in all, eight bits each for the word pieces). It started as
[ms-marco-TinyBERT-L2-v2](https://huggingface.co/cross-encoder/ms-marco-TinyBERT-L2-v2) (Apache 2.0) and was trained in two steps:

1. on about 4,400 questions with 20 listings each, to say what the much larger
   [gte-reranker-modernbert-base](https://huggingface.co/Alibaba-NLP/gte-reranker-modernbert-base) (Apache 2.0) says;
2. on about 17,400 answers to 1,900 questions that an AI graded from 0 (no use) to 3 (exactly this) without knowing which search found them, and on the same
   answers with two other wordings of 1,400 of these questions, as a person says it and as an agent that writes too much.

On 250 further questions that no model was trained on, graded the same way, the first result was useful for 68 of 100 (58 before); with slips of the pen in
the question for 58 (33 before); asked in other words for 48 (43 before), which is why the tool asks for a few words.

`reader.c` is the arithmetic, without any library, and `dots.c` compares the question with every listing. `sh build-wasm.sh` builds both; `export-reader.py` writes `reader.bin` from a trained model.
A new `words.bin` needs a new `reader.bin` only if its list of pieces changes, and always a higher `VERSION` in `index.ts`.

## Anchors

`anchors.ts` is a separate check: are the wallets the search starts its trust from, and those of the known companies
(`apps/mcp/src/known-companies.ts`), still the companies' own?
