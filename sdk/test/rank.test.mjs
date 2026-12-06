// The market's one ranking rule: lowest price per point of reputation, unrated counts as 50.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byCostPerPoint, choose, costPerPoint } from '../src/market.js';

const s = (name, priceValue, reputation, jobs = 1) => ({ name, priceValue, price: `${priceValue} USDC`, reputation, jobs, verified: true, service: 'price attestation' });

test('a 95 at 0.5 beats a 40 at 0.3', () => {
  const list = [s('cheap-poor', 0.3, 40), s('dear-good', 0.5, 95)];
  assert.equal(choose(list, 'price').pick.name, 'dear-good');
  assert.equal([...list].sort(byCostPerPoint)[0].name, 'dear-good');
});

test('an unrated newcomer counts as 50 and beats a proven poor seller at the same price', () => {
  const list = [s('poor', 0.5, 30), s('new', 0.5, 0, 0)];
  assert.equal(costPerPoint(0.5, list[1]), 0.01);
  assert.equal(choose(list, 'price').pick.name, 'new');
});

test('a tie on cost per point goes to the lower price', () => {
  const list = [s('big', 1, 100), s('small', 0.5, 50)];
  assert.equal(choose(list, 'price').pick.name, 'small');
});

test('a score of 0 cannot divide by zero', () => {
  assert.equal(costPerPoint(0.5, s('zero', 0.5, 0)), 0.5);
});

test('an 80 at 0.1 beats a 100 at 5: a better score is not worth fifty times the price', () => {
  const list = [s('top', 5, 100), s('good', 0.1, 80)];
  assert.equal(choose(list, 'price').pick.name, 'good');
});
