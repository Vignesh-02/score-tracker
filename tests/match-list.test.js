import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { groupBySport, onlySports } from '../client/src/lib/matches.js';
import { SPORT_ORDER } from '../client/src/lib/mySports.js';

const m = (id, sport) => ({ id, sport });
const list = [m(1, 'Tennis'), m(2, 'football'), m(3, 'Cricket'), m(4, 'Football'), m(5, 'Basketball'), m(6, 'Kabaddi')];

describe('My sports', () => {
    it('keeps only the chosen sports, ignoring case, or everything when none are chosen', () => {
        assert.deepEqual(onlySports(list, ['Football', 'tennis']).map((x) => x.id), [1, 2, 4]);
        assert.deepEqual(onlySports(list, []).map((x) => x.id), [1, 2, 3, 4, 5, 6]);
        assert.deepEqual(onlySports(list, undefined).length, 6);
    });
});

describe('Live grouped by sport', () => {
    it('follows the usual order, then the rest by name, keeping each sport\'s order', () => {
        const groups = groupBySport(list, [], SPORT_ORDER);
        assert.deepEqual(groups.map((g) => [g.key, g.matches.map((x) => x.id)]), [
            ['football', [2, 4]],
            ['Cricket', [3]],
            ['Basketball', [5]],
            ['Tennis', [1]],
            ['Kabaddi', [6]],
        ]);
    });

    it('puts the visitor\'s sports first, in their order', () => {
        const groups = groupBySport(list, ['Tennis', 'Cricket'], SPORT_ORDER);
        assert.deepEqual(groups.map((g) => g.key), ['Tennis', 'Cricket', 'football', 'Basketball', 'Kabaddi']);
    });
});
