// What isn't listed anywhere at Allotr: gambling, betting, prediction markets, adult content.

import { test } from "node:test";
import assert from "node:assert/strict";
import { isUnlistable, unlistableWord } from "../src/index.ts";

test("listing: gambling, betting and adult services are recognized in any of the seller's texts", () => {
  for (const s of [
    { url: "https://bestcasino.com/play" }, { url: "https://x.example/v1/prediction-markets" }, { url: "https://x.example/polymarket/events" },
    { name: "Sports Odds Data API" }, { description: "NBA scores plus betting odds" }, { description: "Place a bet with one call" }, { tags: ["Sports_Betting"] },
    { name: "Lottery results" }, { description: "Calibrated 1X2 probabilities for every fixture" }, { description: "Online POKER hands" }, { description: "Tahmin ve bahis oranlar\u0131" },
    { url: "https://r18.example/images" }, { description: "AI image generation, 18+ surface" }, { tags: ["nsfw"] },
  ]) assert.equal(isUnlistable(s), true, JSON.stringify(s));
});

test("listing: the word that decided is named, always one of our own list", () => {
  assert.equal(unlistableWord({ description: "Tonight: Online POKER hands" }), "poker");
  assert.equal(unlistableWord({ url: "https://x.example/v1/prediction-markets" }), "prediction markets");
  assert.equal(unlistableWord({ description: "The weather in a city" }), undefined);
});

test("listing: ordinary services that share a word stay", () => {
  for (const s of [
    {}, { url: "https://api.example/v1/crypto/price", description: "Price by ticker; one free slot a day" }, { description: "Football scores, tables and fixtures" },
    { description: "Supports 18+ languages, Node 18+" }, { description: "Your best bet for weather; beats the odds" }, { description: "Adult education courses" },
    { description: "Stock and crypto market data" }, { name: "Alphabet", description: "Better search, between two dates" }, { description: "Drug interactions from PubMed" },
  ]) assert.equal(isUnlistable(s), false, JSON.stringify(s));
});
