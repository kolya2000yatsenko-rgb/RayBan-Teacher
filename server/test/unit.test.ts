// Юнит-тесты расчёта стоимости и даты по Дублину. Запуск: npm run test:unit
import assert from "node:assert/strict";
import { realtimeCost, textCost, translateReservation, voiceReservation } from "../src/pricing.ts";
import { dublinDate } from "../src/usage.ts";

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`✓ ${name}`);
}

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("textCost: terra, без кэша", () => {
  // 2000 входных токенов * $1/M + 500 выходных * $5/M = 0.002 + 0.0025
  near(textCost("gpt-6.1-terra", { input_tokens: 2000, output_tokens: 500 }), 0.0045);
});

test("textCost: кэшированные токены дешевле", () => {
  near(textCost("gpt-6.1-terra", { input_tokens: 2000, output_tokens: 0, input_tokens_details: { cached_tokens: 1000 } }),
    (1000 * 1 + 1000 * 0.05) / 1e6);
});

test("textCost: неизвестная модель — явная ошибка, а не ноль", () => {
  assert.throws(() => textCost("gpt-unknown", { input_tokens: 1 }));
});

test("realtimeCost: mini, аудио вход/выход + текст", () => {
  const c = realtimeCost("gpt-realtime-2.1-mini", {
    input_token_details: { audio_tokens: 600, text_tokens: 1000, cached_tokens: 0 },
    output_token_details: { audio_tokens: 1200, text_tokens: 100 },
  });
  near(c, (600 * 10 + 1000 * 0.6 + 1200 * 20 + 100 * 2.4) / 1e6);
});

test("realtimeCost: кэш вычитается из свежих токенов", () => {
  const c = realtimeCost("gpt-realtime-2.1-mini", {
    input_token_details: { audio_tokens: 1000, cached_tokens: 400, cached_tokens_details: { audio_tokens: 400 } },
  });
  near(c, (600 * 10 + 400 * 0.3) / 1e6);
});

test("резервы растут с длительностью", () => {
  assert.ok(voiceReservation("gpt-realtime-2.1-mini", 10) > voiceReservation("gpt-realtime-2.1-mini", 1));
  near(translateReservation(10), (0.034 + 0.0045) * 10);
});

test("dublinDate: летнее время Ирландии (UTC+1) переносит полночь", () => {
  // 2026-07-01 23:30 UTC — в Дублине уже 2 июля 00:30
  assert.deepEqual(dublinDate(new Date("2026-07-01T23:30:00Z")), { day: "2026-07-02", month: "2026-07" });
  // Зимой Дублин = UTC
  assert.deepEqual(dublinDate(new Date("2026-12-31T23:30:00Z")), { day: "2026-12-31", month: "2026-12" });
});

console.log(`\nВсе ${passed} тестов прошли.`);
