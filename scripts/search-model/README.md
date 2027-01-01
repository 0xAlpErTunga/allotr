# The word model of the seller search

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

`anchors.ts` is a separate check: are the wallets the search starts its trust from, and those of the known companies
(`apps/mcp/src/known-companies.ts`), still the companies' own?
