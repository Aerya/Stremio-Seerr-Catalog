const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandlers, mount } = require('./scrob');

function fixture() {
    const media = [], checks = [], lookups = [], episodes = [];
    const db = {
        db: { transaction: fn => fn },
        addEpisode: episode => episodes.push(episode),
        getUserById: id => [1, 2].includes(id) ? { id } : null,
        getAllUsers: () => [{ id: 1, username: 'alice', password_hash: 'secret' }, { id: 2, display_name: 'Bob' }],
        getFilteredMedia: ({ userId, type }) => media.filter(m => m.user_id === userId && m.type === type),
        addMedia: data => { const m = { id: media.length + 1, ...data }; media.push(m); return m; },
    };
    const dependencies = { db, apiKey: 'secret-key',
        getSeasons: async () => ({seasons: [{season_number: 1, episode_count: 3}]}),
        getDetails: async (id, type) => { lookups.push(id); return { title: 'Demo', tmdb_id: id, type }; },
        checkStreams: async media => checks.push(media.id),
    };
    const response = () => ({ code: 200, headers: {}, status(code) { this.code = code; return this; },
        json(data) { this.data = data; return this; }, set(key, value) { this.headers[key] = value; } });
    const request = (userId = '1', type = 'movie', tmdbId = '123') => ({ headers: {}, params: { userId, type, tmdbId }, body: {} });
    return { media, checks, lookups, episodes, dependencies, handlers: createHandlers(dependencies), response, request };
}

test('all integration routes are protected by key middleware, without query-string keys', () => {
    const f = fixture(), registered = [];
    const app = Object.fromEntries(['use', 'get', 'post'].map(verb => [verb, (...args) => registered.push([verb, ...args])]));
    mount(app, f.dependencies);
    assert.equal(registered[0][0], 'use');
    assert.ok(registered.slice(1).every(route => route[1].startsWith(registered[0][1] + '/')));
    for (const key of [undefined, '', 'bad', 'wrong-key!']) {
        const res = f.response(); let called = false;
        f.handlers.authorize({ headers: { 'x-api-key': key }, query: { apikey: 'secret-key' } }, res, () => called = true);
        assert.equal(res.code, 401); assert.equal(called, false);
    }
    let called = false; const res = f.response();
    f.handlers.authorize({ headers: { 'x-api-key': 'secret-key' } }, res, () => called = true);
    assert.equal(called, true); assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('discovery returns only IDs and names and creates nothing', () => {
    const f = fixture(), res = f.response(); f.handlers.users({}, res);
    assert.deepEqual(res.data, { service: 'SeerrCatalog', apiVersion: 1, users: [{ id: 1, name: 'alice' }, { id: 2, name: 'Bob' }] });
    assert.equal(f.media.length, 0); assert.equal(f.lookups.length, 0);
});

for (const type of ['movie', 'series']) {
    test(`${type} requests and status are isolated by user; duplicates preserve availability`, async () => {
        const f = fixture();
        const first = f.response(); await f.handlers.request(f.request('1', type), first);
        assert.equal(first.code, 201); assert.equal(first.data.created, true);
        const other = f.response(); f.handlers.status(f.request('2', type), other);
        assert.equal(other.data.exists, false);
        f.media[0].streams_available = 1;
        const duplicate = f.response(); await f.handlers.request(f.request('1', type), duplicate);
        assert.deepEqual(duplicate.data, { exists: true, available: true, created: false });
        await f.handlers.request(f.request('2', type), f.response());
        assert.equal(f.media.length, 2);
        assert.equal(f.episodes.length, type === 'series' ? 6 : 0);
        if (type === 'series') assert.deepEqual(f.episodes.map(ep => ep.media_id), [1,1,1,2,2,2]);
        assert.deepEqual(f.media.map(m => m.user_id), [1, 2]);
        await new Promise(setImmediate); assert.equal(f.checks.length, 2);
    });
}

test('concurrent identical requests create one entry and one initial check', async () => {
    const f = fixture();
    await Promise.all([f.handlers.request(f.request(), f.response()), f.handlers.request(f.request(), f.response())]);
    assert.equal(f.media.length, 1); assert.equal(f.lookups.length, 1);
    await new Promise(setImmediate); assert.equal(f.checks.length, 1);
});

test('unknown users, invalid IDs and partial seasons are rejected before metadata or writes', async () => {
    const f = fixture();
    for (const req of [f.request('99'), f.request('0'), f.request('01'), f.request('1', 'music'), f.request('1', 'movie', 'NaN'), { ...f.request(), body: { seasons: [2] } }]) {
        const res = f.response(); await f.handlers.request(req, res); assert.ok(res.code >= 400);
    }
    assert.equal(f.lookups.length, 0); assert.equal(f.media.length, 0);
});

test('failed metadata lookup is not a successful addition and never exposes exception details', async () => {
    const f = fixture(); f.dependencies.getDetails = async () => { throw new Error('private credential'); };
    const res = f.response(); await createHandlers(f.dependencies).request(f.request(), res);
    assert.equal(res.code, 503); assert.ok(!JSON.stringify(res.data).includes('private credential')); assert.equal(f.media.length, 0);
});
