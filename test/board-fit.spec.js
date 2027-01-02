'use strict';
// Auto-Fit on the Control tab: how many columns show the cards largest (control.js).
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer, makeControlStub } = require('./helpers/renderer-harness');

describe('_boardFitPlan', () => {
  before(() => loadRenderer());
  const plan = (input) => makeControlStub()._boardFitPlan(input);

  it('puts two cards side by side on a wide window, not in three columns with one empty', () => {
    const p = plan({ width: 1760, height: 860, groups: [2], headings: 90 });
    assert.equal(p.columns, 2);
    assert.equal(p.fits, true);
    assert.ok(p.gaugeW > 380, `gauges use the width: ${p.gaugeW}`);
  });

  it('stacks two cards on a tall, narrow window', () => {
    assert.equal(plan({ width: 700, height: 1100, groups: [2], headings: 40 }).columns, 1);
  });

  it('gives one card the whole row', () => {
    assert.equal(plan({ width: 1760, height: 860, groups: [1], headings: 40 }).columns, 1);
  });

  it('uses more columns as cards are added, so that all stay in view', () => {
    const four = plan({ width: 1760, height: 860, groups: [4], headings: 40 });
    assert.equal(four.columns, 2, 'four cards: two rows of two');
    assert.equal(four.fits, true);
    const nine = plan({ width: 1760, height: 860, groups: [9], headings: 40 });
    assert.ok(nine.columns >= 3, `nine cards: ${nine.columns} columns`);
  });

  it('counts a row for each Meter Host, because each starts a new row', () => {
    // One card under each of two hosts is two rows whatever the columns, so one wide
    // column is as good as two: the cards are no larger with more.
    const p = plan({ width: 1760, height: 860, groups: [1, 1], headings: 120 });
    assert.equal(p.columns, 1);
    // An empty host (this computer with no meters) adds no row.
    assert.equal(plan({ width: 1760, height: 860, groups: [0, 2], headings: 90 }).columns, 2);
  });

  it('when nothing fits, keeps the most columns that leave a gauge readable', () => {
    const p = plan({ width: 1760, height: 500, groups: [24], headings: 40 });
    assert.equal(p.fits, false);
    assert.ok(p.columns >= 3 && p.columns <= 4, `${p.columns} columns`);
    assert.ok(p.gaugeW >= 200);
  });

  it('never makes a card narrower than it can be read, and survives nothing to show', () => {
    assert.ok(plan({ width: 640, height: 400, groups: [12], headings: 0 }).columns <= 2);
    assert.deepEqual(plan({ width: 0, height: 0, groups: [], headings: 0 }), { columns: 1, gaugeW: 0, fits: false });
    assert.equal(plan({ width: 1000, height: 800, groups: [0], headings: 0 }).columns, 1);
  });
});
